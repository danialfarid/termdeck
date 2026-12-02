import asyncio
import contextlib
import json
import os
import re
import shlex
import shutil
import signal
import sys
from pathlib import Path
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect


class PythonDebugBridge:
    REQUESTS = frozenset({"setBreakpoints", "threads", "stackTrace",
                          "scopes", "variables", "evaluate", "continue", "next", "stepIn", "stepOut", "pause"})
    MAX_MESSAGE_BYTES = 8 * 1024 * 1024
    MAX_RUNS = 12
    runs: dict[str, "PythonDebugRun"] = {}

    @staticmethod
    def launch_configuration(root: Path, command: str, remote: bool = False) -> tuple[str, dict[str, Any]]:
        tokens = shlex.split(command)
        if not root.is_absolute() or (not remote and not root.is_dir()) or not tokens:
            raise ValueError("Choose a workspace directory and a Python command.")
        executable = tokens.pop(0)
        if not re.fullmatch(r"python(?:3(?:\.\d+)?)?", Path(executable).name):
            raise ValueError("Use python script.py [args] or python -m module [args], not a shell command.")
        local = root / ".venv/bin" / executable
        if remote:
            python = str(root / executable) if "/" in executable else executable
        elif "/" in executable:
            python = str((root / executable).absolute())
        elif local.is_file():
            python = str(local)
        else:
            python = shutil.which(executable) or (sys.executable if executable in {"python", "python3"} else "")
        if not python or not tokens:
            raise ValueError("Python interpreter or launch target is missing.")
        config = {"cwd": str(root), "python": [python], "console": "internalConsole", "redirectOutput": True,
                  "subProcess": False, "justMyCode": True, "name": "TermDeck Python", "type": "python"}
        target = tokens.pop(0)
        if target == "-m" and tokens:
            config["module"] = tokens.pop(0)
        elif not target.startswith("-") and (remote or (root / target).is_file()):
            config["program"] = str(root / target) if remote else str((root / target).resolve())
        else:
            raise ValueError("Expected an existing Python script or -m module.")
        return python, {**config, "args": tokens}

    @classmethod
    def adapter_command(cls, start: dict[str, Any]) -> tuple[list[str], dict[str, Any], bool]:
        mode = start.get("mode", "local")
        if mode == "local":
            python, config = cls.launch_configuration(Path(start["root"]), start["command"])
            return [python, "-I", "-m", "debugpy.adapter"], config, False
        if mode not in {"ssh-launch", "ssh-attach"}:
            raise ValueError("Unknown debug target.")
        host = start["host"]
        if not isinstance(host, str) or not re.fullmatch(r"(?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9][\w.-]*", host):
            raise ValueError("Enter an SSH host alias or user@hostname.")
        root = Path(start["remoteRoot"])
        if not root.is_absolute():
            raise ValueError("The remote checkout path must be absolute.")
        ssh = ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oForwardAgent=no",
               "-oConnectTimeout=10", "-oServerAliveInterval=15", "-oServerAliveCountMax=2"]
        if mode == "ssh-attach":
            port = int(start["port"])
            if not 1 <= port <= 65535:
                raise ValueError("Invalid remote debug port.")
            address = {"host": "127.0.0.1", "port": port}
            return [*ssh, "-W", f"127.0.0.1:{port}", host], {"connect": address, "justMyCode": True}, True
        python, config = cls.launch_configuration(root, start["command"], remote=True)
        return [*ssh, host, "exec " + shlex.join([python, "-I", "-m", "debugpy.adapter"])], config, False

    @staticmethod
    async def collect_errors(process: asyncio.subprocess.Process, tail: bytearray) -> None:
        while data := await process.stderr.read(4096):
            tail.extend(data)
            del tail[:-2048]

    @staticmethod
    async def write_packet(process: asyncio.subprocess.Process, packet: dict[str, Any]) -> None:
        data = json.dumps(packet).encode()
        process.stdin.write(f"Content-Length: {len(data)}\r\n\r\n".encode() + data)
        await process.stdin.drain()

    @classmethod
    async def read_packet(cls, process: asyncio.subprocess.Process) -> dict[str, Any]:
        headers = await process.stdout.readuntil(b"\r\n\r\n")
        length = re.search(rb"(?im)^Content-Length:\s*(\d+)\r?$", headers)
        if not length or int(length[1]) > cls.MAX_MESSAGE_BYTES:
            raise ValueError("Invalid or oversized debugger response.")
        return json.loads(await process.stdout.readexactly(int(length[1])))

    @staticmethod
    async def send_packets(websocket: WebSocket, queue: asyncio.Queue) -> None:
        while True:
            packet = await queue.get()
            await asyncio.wait_for(websocket.send_json(packet), 10)

    @staticmethod
    async def receive_requests(websocket: WebSocket, run: "PythonDebugRun", queue: asyncio.Queue) -> None:
        while True:
            packet = await websocket.receive_json()
            if queue is not run.client:
                return
            if packet == {"closeRun": True}:
                await asyncio.shield(run.close())
                await websocket.send_json({"event": "runClosed"})
                return
            await run.forward(packet, queue)

    @classmethod
    async def close_all(cls) -> None:
        await asyncio.gather(*(run.close() for run in list(cls.runs.values())))
        cls.runs.clear()

    @classmethod
    async def serve(cls, websocket: WebSocket) -> None:
        if websocket.scope["state"]["termdeck_read_only"]:
            await websocket.close(code=4403)
            return
        await websocket.accept()
        run = None
        queue = None
        tasks = []
        try:
            start = await asyncio.wait_for(websocket.receive_json(), 30)
            run_id = start["runId"]
            if not isinstance(run_id, str) or not re.fullmatch(r"[0-9a-f]{32}", run_id):
                raise ValueError("Invalid debug run ID.")
            run = cls.runs.get(run_id)
            if run is not None and run.closed:
                raise ValueError("This debug run is closing.")
            if run is None:
                if start.get("resume"):
                    raise ValueError("This debug run is no longer available. Start it again from recent runs.")
                if len(cls.runs) >= cls.MAX_RUNS:
                    ended = next((key for key, current in cls.runs.items() if current.task.done()), None)
                    if ended is None:
                        raise ValueError("Too many open debug runs. Close one before starting another.")
                    cls.runs.pop(ended)
                argv, config, attach = cls.adapter_command(start)
                breakpoints = start["breakpoints"]
                if not isinstance(breakpoints, list) or not all(isinstance(item, dict) for item in breakpoints):
                    raise ValueError("Invalid initial breakpoints.")
                run = cls.runs[run_id] = PythonDebugRun(argv, config, attach, breakpoints)
            queue = run.subscribe()
            tasks = [asyncio.create_task(cls.send_packets(websocket, queue)),
                     asyncio.create_task(cls.receive_requests(websocket, run, queue))]
            finished, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in finished:
                task.result()
        except WebSocketDisconnect:
            pass
        except (ValueError, KeyError, TypeError, OSError, TimeoutError) as error:
            with contextlib.suppress(WebSocketDisconnect):
                await websocket.send_json({"error": str(error), "unavailable": queue is None})
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if run is not None and queue is run.client:
                run.client = None
            if run is not None and run.closed:
                cls.runs.pop(run_id, None)
            with contextlib.suppress(WebSocketDisconnect, RuntimeError):
                await websocket.close()


class PythonDebugRun:
    def __init__(self, argv: list[str], config: dict[str, Any], attach: bool, breakpoints: list[dict[str, Any]]) -> None:
        self.argv, self.config, self.attach, self.breakpoints = argv, config, attach, breakpoints
        self.client: asyncio.Queue | None = None
        self.process: asyncio.subprocess.Process | None = None
        self.sequence = 0
        self.pending: dict[int, tuple[int, asyncio.Queue]] = {}
        self.ready = False
        self.stopped: dict[str, Any] | None = None
        self.output = ""
        self.exit_code: int | None = None
        self.error = ""
        self.finished = False
        self.closed = False
        self.task = asyncio.create_task(self.run())

    def subscribe(self) -> asyncio.Queue:
        if self.client is not None:
            self.disconnect_client("Debug run opened in another viewer.")
        queue: asyncio.Queue = asyncio.Queue(maxsize=16)
        self.client = queue
        self.publish({"snapshot": True, "ready": self.ready, "stopped": self.stopped, "output": self.output,
                      "finished": self.finished, "exitCode": self.exit_code, "warning": self.error})
        return queue

    def publish(self, packet: dict[str, Any]) -> None:
        if self.client is None:
            return
        if self.client.full():
            self.disconnect_client("Debugger viewer fell behind. Reconnect from the bug icon.")
        else:
            self.client.put_nowait(packet)

    def disconnect_client(self, message: str) -> None:
        queue, self.client = self.client, None
        while not queue.empty():
            queue.get_nowait()
        queue.put_nowait({"connectionWarning": message})

    async def send(self, command: str, args: dict[str, Any]) -> int:
        self.sequence += 1
        seq = self.sequence
        await PythonDebugBridge.write_packet(self.process, {"seq": seq, "type": "request", "command": command,
                                                            "arguments": args})
        return seq

    async def forward(self, packet: dict[str, Any], queue: asyncio.Queue) -> None:
        if not isinstance(packet, dict) or packet.get("type") != "request" or packet.get("command") not in PythonDebugBridge.REQUESTS:
            raise ValueError("Unsupported debugger request.")
        if not self.ready or self.finished or self.process is None or len(self.pending) >= 64:
            self.publish({"type": "response", "request_seq": packet["seq"], "success": False,
                          "message": "Debug run is not ready for this request."})
            return
        seq = self.sequence + 1
        self.pending[seq] = packet["seq"], queue
        await self.send(packet["command"], packet["arguments"])

    async def handle_packet(self, packet: dict[str, Any]) -> None:
        event, command, body = packet.get("event"), packet.get("command"), packet.get("body", {})
        if packet.get("type") == "response":
            pending = self.pending.pop(packet["request_seq"], None)
            if pending is not None:
                seq, owner = pending
                if owner is self.client:
                    self.publish({**packet, "request_seq": seq})
            elif not packet["success"]:
                raise ValueError(packet.get("message", f"Debugger {command} failed"))
            elif command == "initialize":
                await self.send("attach" if self.attach else "launch", self.config)
            elif command == "configurationDone":
                self.ready = True
                self.publish({"event": "ready"})
            return
        if event == "initialized":
            for points in self.breakpoints:
                await self.send("setBreakpoints", points)
            await self.send("configurationDone", {})
        elif event == "stopped":
            self.stopped = body
        elif event == "continued":
            self.stopped = None
        elif event == "output" and body.get("category") in {"stdout", "stderr", "console"}:
            self.output = (self.output + body["output"])[-32768:]
        elif event == "exited":
            self.exit_code = body["exitCode"]
        elif event == "terminated":
            self.finished = True
        else:
            return
        self.publish(packet)

    async def run(self) -> None:
        errors = bytearray()
        stderr = None
        try:
            self.process = await asyncio.create_subprocess_exec(*self.argv, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, start_new_session=True)
            stderr = asyncio.create_task(PythonDebugBridge.collect_errors(self.process, errors))
            await self.send("initialize", {"adapterID": "python", "linesStartAt1": True, "columnsStartAt1": True,
                                           "pathFormat": "path"})
            while not self.finished:
                read = PythonDebugBridge.read_packet(self.process)
                await self.handle_packet(await read if self.ready else await asyncio.wait_for(read, 45))
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, ValueError, OSError, TimeoutError) as error:
            self.error = str(error) if not isinstance(error, asyncio.IncompleteReadError) else (
                errors.decode(errors="replace").strip() or "Debugger disconnected. Check SSH, the interpreter and debugpy.")
            self.finished = True
            self.publish({"error": self.error, "failed": True})
        finally:
            process = self.process
            if process is not None and process.returncode is None:
                with contextlib.suppress(BrokenPipeError, ConnectionResetError, TimeoutError):
                    await asyncio.wait_for(self.send("disconnect", {"terminateDebuggee": not self.attach}), 1)
                process.stdin.close()
                try:
                    await asyncio.wait_for(process.wait(), 4)
                except TimeoutError:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                    await process.wait()
            if stderr is not None:
                stderr.cancel()
                await asyncio.gather(stderr, return_exceptions=True)

    async def close(self) -> None:
        if not self.closed:
            self.closed = True
            if not self.finished:
                self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)
