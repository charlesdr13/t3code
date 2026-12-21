import base64
import io
import json
import unittest
import zipfile
from unittest.mock import patch
from urllib.error import HTTPError

import publish as p

BASE, HEAD, TARGET = "a" * 40, "b" * 40, "c" * 40
PATH = f"reviews/7/{HEAD}/{BASE}.json"


def snapshot(sha):
    return {
        "sha": sha,
        "codex": {"t3_code_orchestration_01": "Hello", "t3_code_runtime": "", "t3_code_tools": ""},
        "claude": "Hello", "cursor": "Hello", "acp": "Hello", "linking": "",
        "runtime": {"Cursor": "", "Antigravity": ""},
        "tools": [{"name": "sample", "description": "Read", "inputSchema": {}}],
        "listed": {provider: ["sample"] for provider in p.PROVIDERS},
        "alwaysLoad": [], "env": {"version": 1}, "errors": {}, "recordings": [],
        "playbookExamples": {"calls": [], "notice": "", "prompt": "", "author": ""},
    }


def zipped(raw, name="review.json"):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(name, raw)
    return data.getvalue()


def http_error(code):
    return HTTPError("https://example.invalid", code, "test", {}, None)


class Publication(unittest.TestCase):
    def setUp(self):
        self.run = {
            "id": 12, "repository": {"full_name": p.REPO}, "path": p.WORKFLOW,
            "event": "pull_request", "conclusion": "success", "run_attempt": 2,
            "head_sha": HEAD, "head_repository": {"id": 23}, "head_branch": "feature",
            "pull_requests": [{"number": 7}],
        }
        self.data = {"version": 1, "pr": 7, "before": snapshot(BASE), "after": snapshot(HEAD)}
        self.data["after"]["tools"][0]["description"] = "Read a note"
        self.pr = {"state": "open", "base": {"sha": TARGET},
                   "head": {"sha": HEAD, "repo": {"id": 23}, "ref": "feature"}}
        self.writes = []
        self.base = BASE

    def github(self, path, body=None, *, archive=False):
        if path == "actions/runs/12/artifacts?name=agent-text-2":
            return {"total_count": 1, "artifacts": [{
                "id": 9, "name": "agent-text-2", "size_in_bytes": 500, "expired": False,
            }]}
        if path == "actions/artifacts/9/zip" and archive:
            return zipped(p.encode(self.data))
        if path == "pulls/7":
            return self.pr
        if path == f"compare/{TARGET}...{HEAD}?per_page=1":
            return {"merge_base_commit": {"sha": self.base}}
        if path == "git/ref/heads/j5/agent-text-reviews":
            raise http_error(404)
        if body:
            self.writes.append((path, body))
            return {"sha": "d" * 40}
        self.fail(path)

    def publish(self):
        with patch.object(p, "api", self.github):
            p.publish(self.run)

    def test_first_publication_uses_orphan_then_pinned_status(self):
        self.publish()
        tree, commit, ref, status = self.writes
        self.assertEqual(tree[1]["tree"][0]["path"], PATH)
        self.assertEqual(json.loads(tree[1]["tree"][0]["content"]), self.data)
        self.assertEqual(commit[1]["parents"], [])
        self.assertEqual(ref, ("git/refs", {"ref": "refs/heads/j5/agent-text-reviews", "sha": "d" * 40}))
        self.assertEqual(status[0], f"statuses/{HEAD}")
        self.assertEqual(status[1]["target_url"], f"{p.VIEWER}/7#base={BASE}&head={HEAD}")

    def test_no_change_only_writes_receipt(self):
        self.data["after"] = snapshot(HEAD)
        self.publish()
        self.assertEqual(len(self.writes), 3)
        self.assertEqual(json.loads(self.writes[0][1]["tree"][0]["content"]),
                         {"version": 1, "pr": 7, "base": BASE, "head": HEAD, "changed": False})

    def test_rejects_bad_archive_or_schema(self):
        for data in [zipped(p.encode(self.data), "../review.json"), zipped(b" " * (p.LIMIT + 1)),
                     zipped(b"\xff"), zipped(p.encode({**self.data, "pr": "../7"}))]:
            with self.assertRaises(ValueError):
                p.unpack(data)
        for name in ['sample" onclick="x', "__proto__", "../path"]:
            self.data["after"]["tools"][0]["name"] = name
            with self.assertRaises(ValueError):
                self.publish()
        self.assertFalse(self.writes)

    def test_rejects_wrong_source_and_forged_pr_or_revision(self):
        original = self.run
        for changes in [{"path": "other.yml"}, {"conclusion": "cancelled"}, {"head_sha": TARGET},
                        {"pull_requests": [{"number": 8}]}, {"head_branch": "other"},
                        {"pull_requests": [], "head_repository": {"id": 91}}]:
            self.run = {**original, **changes}
            with self.assertRaises(ValueError):
                self.publish()
        self.assertFalse(self.writes)

    def test_closed_and_superseded_runs_cannot_post_status(self):
        self.pr["state"] = "closed"
        self.publish()
        self.pr["state"] = "open"
        self.pr["head"]["sha"] = TARGET
        self.publish()
        self.pr["head"]["sha"] = HEAD
        self.base = TARGET
        self.publish()
        self.assertFalse(self.writes)

    def test_fork_can_publish_only_after_binding_live_head(self):
        self.run["pull_requests"] = []
        self.publish()
        self.assertEqual(self.writes[-1][0], f"statuses/{HEAD}")

    @patch("publish.time.sleep")
    @patch("publish.api")
    def test_race_rebuilds_from_new_parent_without_force(self, api, _sleep):
        api.side_effect = [
            http_error(404), {"sha": BASE}, {"sha": HEAD}, http_error(422),
            {"object": {"sha": TARGET}}, http_error(404), {"tree": {"sha": HEAD}},
            {"sha": BASE}, {"sha": HEAD}, {},
        ]
        p.store(PATH, b"{}")
        self.assertEqual(api.call_args_list[-3].args[1]["base_tree"], HEAD)
        self.assertEqual(api.call_args_list[-2].args[1]["parents"], [TARGET])
        self.assertEqual(api.call_args.args,
                         ("git/refs/heads/j5/agent-text-reviews", {"sha": HEAD, "force": False}, "PATCH"))

    @patch("publish.api")
    def test_existing_pair_is_immutable(self, api):
        for payload in (b"{}", b'{"changed":false}'):
            api.side_effect = [{"object": {"sha": HEAD}}, {"content": base64.b64encode(b"{}")}]
            if payload == b"{}":
                p.store(PATH, payload)
            else:
                with self.assertRaises(ValueError):
                    p.store(PATH, payload)
        self.assertEqual(api.call_count, 4)


if __name__ == "__main__":
    unittest.main()
