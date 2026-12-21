"""Trusted workflow_run entry point. PR artifacts are data, never Python or shell."""
import base64
import io
import json
import os
import re
import sys
import time
import zipfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

REPO = "Jacksondr5/j5code"
BRANCH = "j5/agent-text-reviews"
WORKFLOW = ".github/workflows/j5-agent-text-capture.yml"
VIEWER = "https://j5-agent-text.lakebed.app/pr"
LIMIT = 1_000_000
PROVIDERS = {"Codex", "Claude Code", "Cursor", "Antigravity"}


def require(ok):
    if not ok:
        raise ValueError("Invalid agent text capture or source run")


def sha(value):
    require(isinstance(value, str) and re.fullmatch("[a-f0-9]{40}", value))
    return value


def token(value):
    require(isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", value))
    require(value not in {"__proto__", "constructor", "prototype", "event"})
    return value


def strings(values):
    require(all(isinstance(v, str) for v in values))


def check_values(value, depth=0):
    require(depth < 40)
    if isinstance(value, dict):
        for key, item in value.items():
            require(key not in {"__proto__", "constructor", "prototype"})
            check_values(key, depth + 1)
            check_values(item, depth + 1)
    elif isinstance(value, list):
        for item in value:
            check_values(item, depth + 1)
    elif isinstance(value, str):
        # Defense in depth for accidentally unsanitized synthetic recordings.
        require(not re.search(r"/(?:home|Users|tmp|private/var)/|github_pat_|gh[pousr]_[\w]{30,}|-----BEGIN .*PRIVATE KEY", value))


def validate_snapshot(s):
    require(set(s) == {
        "sha", "codex", "claude", "cursor", "acp", "runtime", "linking", "tools",
        "recordings", "playbookExamples", "listed", "alwaysLoad", "env", "errors",
    })
    sha(s["sha"])
    strings(s[k] for k in ("claude", "cursor", "acp", "linking"))
    require(set(s["runtime"]) == {"Cursor", "Antigravity"})
    strings(s["runtime"].values())
    codex = s["codex"]
    require({"t3_code_runtime", "t3_code_tools"} <= codex.keys())
    strings(codex.values())
    for key in codex:
        require(re.fullmatch(r"t3_code_(orchestration_\d+|runtime|tools)", key))
    shared = "\n\n".join(v for k, v in codex.items() if k.startswith("t3_code_orchestration_"))
    require(shared and all(s[k].count(shared) == 1 for k in ("claude", "cursor", "acp")))

    names = set()
    require(isinstance(s["tools"], list) and 0 < len(s["tools"]) <= 512)
    for tool in s["tools"]:
        require(set(tool) == {"name", "description", "inputSchema"})
        name = token(tool["name"])
        require(name not in names)
        names.add(name)
        strings([tool["description"]])
        schema = tool["inputSchema"]
        require(isinstance(schema, dict) and isinstance(schema.get("required", []), list))
        for prop in schema.get("properties", {}).values():
            require(isinstance(prop, dict) and isinstance(prop.get("description", ""), str))
    require(set(s["listed"]) == PROVIDERS)
    for group in [s["alwaysLoad"], *s["listed"].values()]:
        require(isinstance(group, list) and len(group) == len(set(group)) and set(group) <= names)

    extra = s["playbookExamples"]
    require(set(extra) - {"noRun"} == {"calls", "author", "prompt", "notice"})
    strings(extra[k] for k in ("author", "prompt", "notice"))
    calls = s["recordings"] + extra["calls"]
    if "noRun" in extra:
        calls.append(extra["noRun"])
    require(isinstance(calls, list) and len(calls) <= 512)
    seen = set()
    for call in calls:
        require(set(call) == {"tool", "id", "label", "input", "error", "result"})
        key = (call["tool"], token(call["id"]))
        require(key[0] in names and key not in seen)
        seen.add(key)
        require(isinstance(call["label"], str) and call["label"])
        require(isinstance(call["error"], bool))
        require(isinstance(call["input"], dict) and isinstance(call["result"], dict))
    require(isinstance(s["env"]["version"], int))
    strings(v for k, v in s["env"].items() if k != "version")
    for error in s["errors"].values():
        require(set(error) == {"code", "message"})
        strings(error.values())


def validate(raw):
    require(len(raw) <= LIMIT)
    obj = json.loads(raw.decode("utf-8"))
    require(set(obj) == {"version", "pr", "before", "after"})
    require(type(obj["version"]) is int and obj["version"] == 1)
    require(type(obj["pr"]) is int and 0 < obj["pr"] < 10**9)
    check_values(obj)
    for side in ["before", "after"]:
        validate_snapshot(obj[side])
    # Serialize what we checked, never publish the original untrusted bytes.
    require(len(encode(obj)) <= LIMIT)
    return obj


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def unpack(data):
    require(len(data) <= LIMIT + 4096)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        require(archive.namelist() == ["review.json"])
        info = archive.infolist()[0]
        require(info.orig_filename == "review.json" and 0 < info.file_size <= LIMIT)
        require(info.compress_type in (zipfile.ZIP_DEFLATED, zipfile.ZIP_STORED))
        with archive.open(info) as member:
            return validate(member.read(LIMIT + 1))


def api(path, body=None, method=None, *, archive=False):
    request = Request(f"https://api.github.com/repos/{REPO}/{path}",
                      data=encode(body) if body else None, method=method,
                      headers={"Content-Type": "application/json", "User-Agent": "j5-agent-text"})
    # Artifact downloads redirect to a signed URL. Keep the token on api.github.com.
    request.add_unredirected_header("Authorization", "Bearer " + os.environ["GH_TOKEN"])
    with urlopen(request, timeout=30) as response:
        if archive:
            return response.read(LIMIT + 4097)
        return json.load(response)


def read_optional(path):
    try:
        return api(path)
    except HTTPError as error:
        if error.code != 404:
            raise
        return None


def store(path, payload):
    # Create an orphan branch once, then append immutable files with optimistic
    # fast-forwards. Rebuild on the new tree if another PR won the race.
    ref = f"heads/{BRANCH}"
    for attempt in range(5):
        tip = read_optional(f"git/ref/{ref}")
        parents = []
        tree = {"tree": [{"path": path, "type": "blob", "mode": "100644",
                          "content": payload.decode("utf-8")}]}
        if tip:
            parent = sha(tip["object"]["sha"])
            existing = read_optional(f"contents/{path}?ref={parent}")
            if existing:
                require(base64.b64decode(existing["content"]) == payload)
                return
            parents = [parent]
            tree["base_tree"] = api(f"git/commits/{parent}")["tree"]["sha"]
        commit = api("git/commits", {
            "message": f"Publish {path}", "tree": api("git/trees", tree)["sha"], "parents": parents,
        })
        try:
            if parents:
                api(f"git/refs/{ref}", {"sha": commit["sha"], "force": False}, "PATCH")
            else:
                api("git/refs", {"ref": f"refs/{ref}", "sha": commit["sha"]})
            return
        except HTTPError as error:
            if error.code not in (409, 422) or attempt == 4:
                raise
            time.sleep(2 ** attempt)


def publish(run):
    require(run["repository"]["full_name"] == REPO and run["path"] == WORKFLOW)
    require(run["event"] == "pull_request" and run["conclusion"] == "success")
    head = sha(run["head_sha"])
    artifacts = api(f"actions/runs/{int(run['id'])}/artifacts?name=agent-text-{int(run['run_attempt'])}")
    require(artifacts["total_count"] == 1)
    artifact, = artifacts["artifacts"]
    require(artifact["name"] == f"agent-text-{run['run_attempt']}" and not artifact["expired"])
    require(0 < artifact["size_in_bytes"] <= LIMIT + 4096)
    review = unpack(api(f"actions/artifacts/{int(artifact['id'])}/zip", archive=True))
    number = review["pr"]
    require(review["after"]["sha"] == head)
    # Fork runs may have no pull_requests array entries. Always bind the head
    # SHA, source repo and branch to the live PR on the destination repository.
    if run["pull_requests"]:
        require(any(p["number"] == number for p in run["pull_requests"]))
    pr = api(f"pulls/{number}")
    if pr["state"] != "open" or pr["head"]["sha"] != head:
        print("Skipping closed or superseded PR.")
        return
    require(pr["head"]["repo"]["id"] == run["head_repository"]["id"])
    require(pr["head"]["ref"] == run["head_branch"])
    target = sha(pr["base"]["sha"])
    base = sha(api(f"compare/{target}...{head}?per_page=1")["merge_base_commit"]["sha"])
    if review["before"]["sha"] != base:
        print("Merge base changed. Skipping obsolete capture.")
        return

    path = f"reviews/{number}/{head}/{base}.json"
    if {**review["before"], "sha": head} == review["after"]:
        # Keep a small receipt so a manual lookup can distinguish this from a pending capture.
        store(path, encode({"version": 1, "pr": number, "base": base, "head": head, "changed": False}))
        print("No captured agent text changed.")
        return
    store(path, encode(review))
    url = f"{VIEWER}/{number}#base={base}&head={head}"
    api(f"statuses/{head}", {
        "state": "success", "context": "Review agent text", "target_url": url,
        "description": f"Open the agent text diff for PR #{number} at {head[:7]}",
    })
    print(url)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--validate"]:
        validate(Path(sys.argv[2]).read_bytes())
    else:
        publish(json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())["workflow_run"])
