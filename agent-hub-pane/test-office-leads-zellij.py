#!/usr/bin/env python3
"""Real Zellij acceptance; uses one uniquely named session and isolated sockets/home."""
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import signal
import struct
import subprocess
import tempfile
import termios
import threading
import time
import uuid

HERE = Path(__file__).resolve().parent


def fixture(root, enabled):
    session = f"office-leads-test-{uuid.uuid4().hex[:12]}"
    env = {"PATH": os.environ["PATH"], "TERM": "xterm-256color", "SHELL": "/bin/sh"}
    for key in ("HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "ZELLIJ_SOCKET_DIR"):
        path = root / key
        path.mkdir(mode=0o700)
        env[key] = str(path)
    registry = Path(env["HOME"]) / ".pi/agents"
    roster = root / "leads.json"
    roster.write_text(json.dumps({"version": 1, "leads": ["alpha", "stale", "missing"]}))
    roster.chmod(0o600)
    config = root / "config.kdl"
    config.write_text("session_serialization false\nshow_release_notes false\nshow_startup_tips false\n")
    agent = root / "lead.py"
    agent.write_text('''import json, os, sys, time
from pathlib import Path
name = sys.argv[1]
pane = os.environ['ZELLIJ_PANE_ID'].removeprefix('terminal_')
now = int(time.time() * 1000)
record = dict(id=name, name='display-alias', declared_name=name, pid=os.getpid(), cwd=os.getcwd(),
              startedAt=now, heartbeat=now if name != 'stale' else now - 60000,
              status='waiting', visibility='global', zellij=dict(sessionName=os.environ['ZELLIJ_SESSION_NAME'], paneId=int(pane)))
registry = Path.home() / '.pi/agents'
while not registry.is_dir():
    time.sleep(0.05)
(registry / (name + '.json')).write_text(json.dumps(record))
time.sleep(60)
''')
    layout = root / "layout.kdl"
    quote = lambda value: json.dumps(str(value))
    hub = quote(HERE / 'pi-agents-pane')
    office = quote(HERE / 'pi-office-leads-pane')
    office_layout = f'pane name="office" command={office} {{ args "--roster" {quote(roster)}; }}' if enabled else ""
    layout.write_text(f'''layout {{
 tab name="source" focus=true {{
  {office_layout}
  pane name="hub" command={hub} {{ args "--scope" "not-an-office-lead"; }}
 }}
 tab name="target" {{
  pane name="alpha" command="python3" cwd={quote(root)} {{ args {quote(agent)} "alpha"; }}
 }}
 tab name="old" {{
  pane name="stale" command="python3" cwd={quote(root)} {{ args {quote(agent)} "stale"; }}
 }}
}}
''')

    def run(*argv):
        return subprocess.check_output(["zellij", *argv], cwd=root, env=env, text=True, timeout=5, stderr=subprocess.DEVNULL)

    def action(*argv):
        return run("--session", session, "action", *argv)

    def until(check, label):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                result = check()
                if result:
                    return result
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired, json.JSONDecodeError):
                pass
            time.sleep(0.05)
        raise AssertionError((label, bytes(tail)))

    def resize(fd, columns):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, columns, 0, 0))

    run("--config", str(config), "attach", "--create-background", session)
    master, slave = pty.openpty()
    resize(slave, 120)
    def controlling_tty():
        os.setsid()
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    client = None
    tail = bytearray()
    def drain():
        try:
            while chunk := os.read(master, 65536):
                tail.extend(chunk)
                del tail[:-1000]
        except OSError as error:
            if error.errno not in (errno.EIO, errno.EBADF):
                raise
    try:
        initial = json.loads(action("list-tabs", "--json"))[0]["tab_id"]
        action("new-tab", "--layout", str(layout), "--cwd", str(root))
        action("close-tab-by-id", str(initial))
        client = subprocess.Popen(["zellij", "--config", config, "attach", session],
                                  cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave, preexec_fn=controlling_tty)
        threading.Thread(target=drain, daemon=True).start()
        def inventory():
            return json.loads(action("list-panes", "--all", "--json"))
        def find_hub():
            panes = inventory()
            return panes if any(p["title"] == "hub" for p in panes) else None
        found = until(find_hub, "Hub pane not found")
        offices = [p for p in found if p["title"] == "office"]
        if not enabled:
            assert not offices
            scoped = next(p for p in found if p["title"] == "hub")
            pane = action("new-pane", "--tab-id", str(scoped["tab_id"]), "--direction", "down", "--name", "Office Leads",
                          "--", str(HERE / "pi-office-leads-pane"), "--roster", str(roster)).strip()
            assert re.fullmatch(r"terminal_\d+", pane), pane
            target = int(pane.removeprefix("terminal_"))
            until(lambda: any(p["id"] == target and not p["is_plugin"] and not p["exited"] and p["tab_id"] == scoped["tab_id"]
                              for p in inventory()), "added Office Leads pane did not retain the scoped Hub tab")
            until(lambda: "Office Leads" in action("dump-screen", "--pane-id", pane), "added pane did not render")
            assert any(p["id"] == scoped["id"] and not p["is_plugin"] and not p["exited"] for p in inventory())
            return
        assert len(offices) == 1
        office_id = str(offices[0]["id"])
        def active():
            tabs = json.loads(action("list-tabs", "--json"))
            return next((tab["name"] for tab in tabs if tab.get("active") is True), None)
        screen = lambda: action("dump-screen", "--pane-id", office_id)
        def key(*values):
            action("write", "--pane-id", office_id, *map(str, values))
        until(lambda: "missing alpha" in screen(), "initial missing row not rendered")
        registry.mkdir(parents=True, mode=0o700)
        until(lambda: all(row in screen() for row in ("live alpha", "stale stale", "missing missing")), "roster did not update when Hub registry appeared")
        assert active() == "source", action("list-tabs", "--json")
        action("focus-pane-id", f"terminal_{office_id}")
        original_cols = next(p["pane_columns"] for p in inventory() if str(p["id"]) == office_id)
        resize(master, 27)
        client.send_signal(signal.SIGWINCH)
        until(lambda: next(p["pane_columns"] for p in inventory() if str(p["id"]) == office_id) < original_cols, "pane did not resize")
        until(lambda: "> live alpha" in screen() and "Select" in screen() and "Quit" not in screen(), "clipped redraw not observed")
        key(106)
        until(lambda: "> stale stale" in screen(), "stale row not selected")
        key(13)
        until(lambda: "No verified target" in screen(), "stale target not refused")
        assert active() == "source"
        key(106)
        until(lambda: "> missing missing" in screen(), "missing row not selected")
        key(13)
        until(lambda: "No verified target" in screen(), "missing target not refused")
        assert active() == "source"
        path = registry / "alpha.json"
        alpha = json.loads(path.read_text())
        key(107, 107)
        until(lambda: "> live alpha" in screen(), "live row not selected")
        path.write_text(json.dumps({**alpha, "zellij": {**alpha["zellij"], "sessionName": "other-session"}}))
        until(lambda: "> no local pane alpha" in screen(), "other-session lead not refused")
        key(13)
        until(lambda: "No verified target" in screen(), "other-session target request did not return a refusal")
        assert active() == "source"
        path.write_text(json.dumps(alpha))
        duplicate = registry / "duplicate.json"
        duplicate.write_text(json.dumps({**alpha, "id": "duplicate"}))
        until(lambda: "> ambiguous alpha" in screen(), "duplicate lead not refused")
        key(13)
        until(lambda: "No verified target" in screen(), "ambiguous target request did not return a refusal")
        assert active() == "source"
        duplicate.unlink()
        until(lambda: "> live alpha" in screen(), "watcher did not restore the live row")
        replacement = registry.with_name("next-agents")
        replacement.mkdir(mode=0o700)
        registry.rename(registry.with_name("old-agents"))
        replacement.rename(registry)
        until(lambda: "> missing alpha" in screen(), "registry replacement not observed")
        path.write_text(json.dumps(alpha))
        until(lambda: "> live alpha" in screen(), "watcher did not follow the replacement registry")
        action("focus-pane-id", f"terminal_{office_id}")
        until(lambda: re.search(rf"^\s*\d+\s+terminal_{office_id}\s", action("list-clients"), re.M), "attached fixture client did not focus Office Leads")
        os.write(master, b"\r")
        until(lambda: active() == "target", "the live lead tab was not selected")
        until(lambda: re.search(r"Tab jump veri", screen()), "in-pane jump receipt missing")
    finally:
        subprocess.run(["zellij", "kill-session", session], cwd=root, env=env, timeout=5,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        if client is not None:
            if client.poll() is None:
                client.terminate()
            try:
                client.wait(timeout=3)
            except subprocess.TimeoutExpired:
                client.kill()
                client.wait(timeout=3)
        os.close(slave)
        os.close(master)


if __name__ == "__main__":
    for enabled in (False, True):
        with tempfile.TemporaryDirectory(prefix="office-leads-test-") as temp:
            fixture(Path(temp), enabled)
    print("Office Leads: opt-out, targeted tiled add, resize, stale/missing/duplicate/foreign refusal, registry replacement, and real tab-jump receipt verified")
