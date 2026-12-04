"""One ephemeral Codex app-server session with a closed, logged file broker (macOS)."""

import argparse
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time


DISABLED = ("apps", "plugins", "memories", "multi_agent", "multi_agent_v2", "shell_tool",
            "unified_exec", "computer_use", "browser_use", "view_image",
            "code_mode", "code_mode_only")
CONFIG = ("project_doc_max_bytes=0", "skills.include_instructions=false",
          "skills.max_context_tokens=1", "memories.use_memories=false", 'web_search="disabled"',
          "mcp_servers={}")
BROKER = ("Work in the virtual editor supplied for this task. list_files and read_lines show its contents. "
          "replace_text submits a proposed change to an in-memory candidate buffer that is available "
          "on subsequent reads. The evaluator applies accepted proposals after the turn. "
          "Use repository-relative paths. The workspace listing is available with list_files. "
          "When using functions.exec, call one broker tool at a time with exactly this expression: "
          'text(await tools.NAME(JSON_OBJECT)). Use strict JSON with double-quoted keys and strings. '
          "Return a concise final answer after completing the request.")


def tool(name, description, schema):
    return {"type": "function", "name": name, "description": description, "deferLoading": False,
            "inputSchema": {"type": "object", "properties": schema, "required": list(schema),
                            "additionalProperties": False}}


STRING = {"type": "string"}
INTEGER = {"type": "integer", "minimum": 1}
LIST = tool("list_files", "List the workspace file paths.", {})
READ = tool("read_lines", "Read inclusive 1-based lines of a workspace file, up to 250 at once.",
            {"path": STRING, "start": INTEGER, "end": INTEGER})
REPLACE = tool("replace_text", "Propose an in-memory edit to an editable file by replacing one unique nonempty literal occurrence.",
               {"path": STRING, "old": STRING, "new": STRING})


def wrapper_tool(source, names):
    # Even when code mode is disabled, some model/provider pairs expose dynamic
    # tools through this shell-less wrapper. Permit a single broker call only.
    match = re.fullmatch(r"\s*text\s*\(\s*await\s+tools\.(\w+)\s*\(\s*(\{.*\})\s*\)\s*\)\s*;?\s*",
                         source or "", re.DOTALL)
    if match and match[1] in names:
        try:
            args = json.loads(match[2])
        except ValueError:
            return False
        return isinstance(args, dict)
    return False


def file_map(root, filenames):
    result = {}
    for name in filenames:
        path = root / name
        if not isinstance(name, str) or not name or Path(name).as_posix() != name or Path(name).is_absolute():
            raise ValueError("expected normalized relative filename")
        if path.resolve() != path or not path.is_relative_to(root) or not path.is_file():
            raise ValueError("non-regular or indirect path in workspace")
        result[name] = path
    return result


class InvalidRun(Exception):
    pass


def run_model(cwd, prompt, model, outdir, read_files, editable_files, judge=False):
    """Return validity, final text and observed reads/writes; preserve exact evidence on disk."""
    cwd, outdir = Path(cwd).resolve(), Path(outdir).resolve()
    files = file_map(cwd, read_files)
    editable = set(editable_files)
    buffers = {}
    if not editable <= files.keys() or (judge and editable):
        raise ValueError("unexpected editable paths")
    outdir.mkdir(parents=True, exist_ok=True)
    result = dict(valid=False, final="", reads=[], writes=[], model=model, error=None)
    allowed = [LIST, READ] + ([REPLACE] if editable else [])
    allowed_names = {spec["name"] for spec in allowed}
    sandbox = '(version 1)(allow default)(deny file-read-data (literal %s))' % json.dumps(
        str(Path.home() / ".codex/AGENTS.md"))
    cmd = ["/usr/bin/sandbox-exec", "-p", sandbox, shutil.which("codex"), "--no-daemon",
           "-s", "read-only", "-a", "never"]
    for feature in DISABLED:
        cmd.extend(["--disable", feature])
    for setting in CONFIG:
        cmd.extend(["-c", setting])
    cmd.extend(["app-server", "--stdio"])
    env = dict(os.environ, THREAD_HANDOFF_DISABLE="1")
    # The thread's actual OS cwd is empty. Git history and all run materials are
    # visible only if an exact relative file is exposed through this broker.
    with tempfile.TemporaryDirectory(prefix="model-session-") as empty, \
            (outdir / "transcript.jsonl").open("x") as log, \
            (outdir / "server.stderr").open("x") as stderr:
        def record(event, **fields):
            print(json.dumps({"event": event, **fields}), file=log, flush=True)

        record("configuration", model=model, prompt=prompt, developer=BROKER, config=CONFIG,
               disabled=DISABLED, tools=list(sorted(allowed_names)), judge=judge,
               capability_roots=[], environments=[], cwd_contains_files=False,
               allow_read=sorted(files), allow_edit=sorted(editable))
        process = subprocess.Popen(cmd, cwd=empty, env=env, stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=stderr, text=True, bufsize=1)
        messages = queue.Queue()

        def pump():
            try:
                for line in process.stdout:
                    messages.put(json.loads(line))
            finally:
                messages.put(None)
        threading.Thread(target=pump, daemon=True).start()
        deadline = time.monotonic() + 600
        calls = {"model": 0, "broker": 0}

        def send(message):
            process.stdin.write(json.dumps(message) + "\n")
            process.stdin.flush()

        def recv():
            timeout = deadline - time.monotonic()
            if timeout <= 0:
                raise InvalidRun("session timed out")
            try:
                message = messages.get(timeout=timeout)
            except queue.Empty:
                raise InvalidRun("session timed out") from None
            if message is None:
                raise InvalidRun(f"app-server closed connection ({process.poll()})")
            return message

        def rpc(number, method, params):
            send({"id": number, "method": method, "params": params})
            while True:
                message = recv()
                if "method" in message and "id" in message:
                    raise InvalidRun("unexpected request before turn: " + message["method"])
                if message.get("id") == number:
                    if "error" in message:
                        raise InvalidRun(f"{method}: {message['error']}")
                    return message["result"]

        def handle_call(message):
            p = message["params"]
            name, args = p["tool"], p["arguments"]
            calls["broker"] += 1
            if name not in allowed_names or p.get("namespace") not in (None, ""):
                raise InvalidRun("unsupported dynamic tool: " + name)
            ok = True
            if name == "list_files":
                output = "\n".join(sorted(files))
            elif args.get("path") not in files:
                raise InvalidRun("attempted read/edit outside the supplied files")
            elif name == "read_lines":
                start, end = args.get("start"), args.get("end")
                if type(start) is not int or type(end) is not int or start < 1 or end < start:
                    ok, output = False, "Specify a positive 1-based inclusive line range."
                else:
                    path = args["path"]
                    body = buffers[path] if path in buffers else files[path].read_text()
                    lines = body.splitlines(keepends=True)
                    last = min(end, start + 249, len(lines))
                    output = "".join(lines[start-1:last])
                    result["reads"].append({"path": args["path"], "start": start, "end": last,
                                            "bytes": len(output.encode()), "total_lines": len(lines)})
            else:
                file = args.get("path")
                if file not in editable:
                    raise InvalidRun("attempted edit outside editable files")
                old, new = args["old"], args["new"]
                original = buffers[file] if file in buffers else files[file].read_text()
                if not old or original.count(old) != 1:
                    ok, output = False, "Expected one unique nonempty literal occurrence."
                else:
                    buffers[file] = original.replace(old, new, 1)
                    result["writes"].append(file)
                    output = "Candidate buffer updated."
            record("tool", call=p["callId"], name=name, args=args, success=ok, output=output)
            send({"id": message["id"], "result": {"success": ok,
                  "contentItems": [{"type": "inputText", "text": output}]}})

        try:
            rpc(1, "initialize", {"clientInfo": {"name": "workspace_evaluation", "version": "1"},
                                  "capabilities": {"experimentalApi": True}})
            send({"method": "initialized"})
            start = rpc(2, "thread/start", {
                "model": model, "allowProviderModelFallback": False, "cwd": empty,
                "approvalPolicy": "never", "sandbox": "read-only", "ephemeral": True,
                "selectedCapabilityRoots": [], "environments": [], "runtimeWorkspaceRoots": [],
                "dynamicTools": allowed, "developerInstructions": BROKER,
                "experimentalRawEvents": True,
            })
            result["thread_id"] = start["thread"]["id"]
            sources = start.get("instructionSources")
            record("started", model=start["model"], thread_id=result["thread_id"],
                   instruction_sources=sources, sandbox=start["sandbox"], approval=start["approvalPolicy"])
            if (sources != [] or start["model"] != model or start["sandbox"]["type"] != "readOnly"
                    or start["approvalPolicy"] != "never"):
                raise InvalidRun("unexpected bootstrap instructions, model or permissions")
            rpc(3, "turn/start", {"threadId": result["thread_id"], "environments": [], "effort": "medium",
                                  "input": [{"type": "text", "text": prompt, "text_elements": []}]})
            while True:
                msg = recv()
                method = msg.get("method", "")
                p = msg.get("params", {})
                if "id" in msg and method:
                    if method != "item/tool/call":
                        raise InvalidRun("unbrokered server request: " + method)
                    handle_call(msg)
                elif method in ("item/started", "item/completed"):
                    item = p["item"]
                    kind = item["type"]
                    record("item", stage=method, kind=kind, id=item.get("id"))
                    if kind not in {"dynamicToolCall", "functionCallOutput", "reasoning",
                                    "agentMessage", "userMessage"}:
                        raise InvalidRun("unbrokered item: " + kind)
                    if kind == "functionCallOutput" and item["name"] not in (allowed_names | {"exec"}):
                        raise InvalidRun("unbrokered function output: " + item["name"])
                    if kind == "agentMessage" and method == "item/completed":
                        record("message", phase=item.get("phase"), text=item["text"])
                        result["final"] = item["text"]
                elif method == "rawResponseItem/completed":
                    item = p["item"]
                    kind = item.get("type")
                    if kind in ("function_call", "custom_tool_call"):
                        record("raw_call", name=item.get("name"), arguments=item.get("arguments"), input=item.get("input"))
                        calls["model"] += 1
                        wrapper = item.get("name") == "exec" and wrapper_tool(item.get("input"), allowed_names)
                        if item.get("name") not in allowed_names and not wrapper:
                            raise InvalidRun("unbrokered model function: " + str(item.get("name")))
                elif method == "thread/tokenUsage/updated":
                    result["usage"] = p.get("tokenUsage")
                elif method == "turn/completed":
                    if p["turn"]["status"] != "completed":
                        raise InvalidRun("turn failed: " + str(p["turn"].get("error")))
                    if calls["model"] != calls["broker"]:
                        raise InvalidRun("unmatched model and broker calls")
                    if not result["final"]:
                        raise InvalidRun("no final model output")
                    result["valid"] = True
                    break
                elif method == "error":
                    record("server_error", error=p.get("error"), retry=p.get("willRetry"))
                    if not p.get("willRetry"):
                        raise InvalidRun(str(p.get("error")))
        except (InvalidRun, BrokenPipeError) as exc:
            result["error"] = str(exc)
        finally:
            process.terminate()
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        if result["valid"]:
            for file, body in buffers.items():
                files[file].write_text(body)
        record("result", valid=result["valid"], error=result["error"])
    (outdir / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("cwd", "outdir", "model", "prompt"):
        parser.add_argument("--" + key, required=True)
    parser.add_argument("--read", action="append", default=[])
    parser.add_argument("--edit", action="append", default=[])
    parser.add_argument("--judge", action="store_true")
    cli = parser.parse_args()
    outcome = run_model(cli.cwd, cli.prompt, cli.model, cli.outdir, cli.read, cli.edit, cli.judge)
    print(json.dumps(outcome))
    raise SystemExit(0 if outcome["valid"] else 1)
