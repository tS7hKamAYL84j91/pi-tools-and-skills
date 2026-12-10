#!/usr/bin/env python3
"""Real Zellij acceptance; uses one uniquely named session and isolated sockets/home."""
from contextlib import contextmanager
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
import sys
import tempfile
import termios
import threading
import time
import uuid

HERE = Path(__file__).resolve().parent


def fixture(root, enabled, *, roster_mode=0o600, roster_dir_mode=0o700):
    # Keep the Unix socket path short even when the fixture root or TMPDIR is deeply nested.
    with tempfile.TemporaryDirectory(prefix="office-zj-", dir="/tmp") as sockets:
        run_fixture(root, enabled, sockets, roster_mode, roster_dir_mode)


def run_fixture(root, enabled, sockets, roster_mode, roster_dir_mode):
    session = f"office-leads-test-{uuid.uuid4().hex[:12]}"
    env = {"PATH": os.environ["PATH"], "TERM": "xterm-256color", "SHELL": "/bin/sh",
           "PI_AGENTS_PANE_STARTUP_DELAY": "0", "ZELLIJ_SOCKET_DIR": sockets}
    for key in ("HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR"):
        path = root / key
        path.mkdir(mode=0o700)
        env[key] = str(path)
    registry = Path(env["HOME"]) / ".pi/agents"
    roster_dir = root / "roster"
    roster_dir.mkdir()
    roster_dir.chmod(roster_dir_mode)
    roster = roster_dir / "leads.json"
    roster.write_text(json.dumps({"version": 1, "leads": ["alpha", "stale", "missing"]}))
    roster.chmod(roster_mode)
    config = root / "config.kdl"
    config.write_text("session_serialization false\nshow_release_notes false\nshow_startup_tips false\n")
    agent = root / "lead.py"
    agent.write_text('''import json, os, sys, time
from pathlib import Path
name = sys.argv[1]
pane = os.environ['ZELLIJ_PANE_ID'].removeprefix('terminal_')
now = int(time.time() * 1000)
record = dict(id=name, name=name if name == 'desk' else 'display-alias', declared_name=name, pid=os.getpid(), cwd=os.getcwd(),
              startedAt=now, heartbeat=now if name != 'stale' else now - 60000,
              status='waiting', model='fixture', visibility='global', zellij=dict(sessionName=os.environ['ZELLIJ_SESSION_NAME'], paneId=int(pane)))
registry = Path.home() / '.pi/agents'
while not registry.is_dir():
    time.sleep(0.05)
(registry / (name + '.json')).write_text(json.dumps(record))
time.sleep(60)
''')
    layout = root / "layout.kdl"
    quote = lambda value: json.dumps(str(value))
    hub = quote(HERE / 'pi-agents-pane')
    office_args = f'"--roster" {quote(roster)}' if enabled else ""
    layout.write_text(f'''layout {{
 tab name="source" focus=true {{
  pane name="hub" size="70%" command={hub} {{ args "--scope" "desk" "--interval" "0.25" {office_args}; }}
  pane name="desk" command="python3" cwd={quote(root)} {{ args {quote(agent)} "desk"; }}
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

    def resize(fd, columns, rows=24):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))

    def attach(slave_fd):
        # Set the controlling TTY in a fresh process, not a preexec_fn after
        # the first client's drain thread has started.
        command = "import fcntl, os, sys, termios; fcntl.ioctl(0, termios.TIOCSCTTY, 0); os.execvp(sys.argv[1], sys.argv[1:])"
        return subprocess.Popen([sys.executable, "-c", command, "zellij", "--config", config, "attach", session],
                                cwd=root, env=env, stdin=slave_fd, stdout=slave_fd, stderr=slave_fd, start_new_session=True)
    client = None
    tail = bytearray()
    client_rendered = threading.Event()

    def drain(fd, buffer):
        try:
            while chunk := os.read(fd, 65536):
                buffer.extend(chunk)
                # Server-side focus and dump-screen can succeed while the client is still loading.
                if fd == master and b"waiting" in buffer:
                    client_rendered.set()
                del buffer[:-1000]
        except OSError as error:
            if error.errno not in (errno.EIO, errno.EBADF):
                raise

    def stop_client(process):
        if process.poll() is None:
            process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=3)

    @contextmanager
    def second_client():
        fd, tty = pty.openpty()
        try:
            resize(tty, 120)
            process = attach(tty)
            thread = threading.Thread(target=drain, args=(fd, bytearray()), daemon=True)
            thread.start()
            try:
                yield
            finally:
                stop_client(process)
        finally:
            os.close(tty)
            os.close(fd)
    master, slave = pty.openpty()
    started = False
    try:
        resize(slave, 120)
        subprocess.run(["zellij", "--config", str(config), "attach", "--create-background", session],
                       cwd=root, env=env, timeout=5, stdout=subprocess.DEVNULL, check=True)
        started = True
        initial = json.loads(action("list-tabs", "--json"))[0]["tab_id"]
        action("new-tab", "--layout", str(layout), "--cwd", str(root))
        action("close-tab-by-id", str(initial))
        client = attach(slave)
        threading.Thread(target=drain, args=(master, tail), daemon=True).start()
        def inventory():
            return json.loads(action("list-panes", "--all", "--json"))
        def find_hub():
            panes = inventory()
            return panes if any(p["title"] == "hub" for p in panes) else None
        found = until(find_hub, "Hub pane not found")
        hub_pane = next(p for p in found if p["title"] == "hub")
        hub_id = f'terminal_{hub_pane["id"]}'
        source_terminals = [p for p in found if p["tab_id"] == hub_pane["tab_id"] and not p["is_plugin"]]
        assert sorted(p["title"] for p in source_terminals) == ["desk", "hub"], source_terminals
        def active():
            tabs = json.loads(action("list-tabs", "--json"))
            return next((tab["name"] for tab in tabs if tab.get("active") is True), None)
        def screen(*flags):
            return action("dump-screen", "--pane-id", hub_id, *flags)
        def key(*values):
            action("write", "--pane-id", hub_id, *map(str, values))
        def client_focused(pane, client_id=r"\d+"):
            return re.search(rf"^\s*({client_id})\s+{pane}\s", action("list-clients"), re.M)
        if roster_mode != 0o600 or roster_dir_mode != 0o700:
            def rejected():
                pane = next(p for p in inventory() if p["id"] == hub_pane["id"] and not p["is_plugin"])
                return pane if pane["exited"] else None
            exited = until(rejected, "sidebar did not exit with a non-private roster")
            assert exited["exit_status"] == 2, exited
            until(lambda: "requires an interactive Zellij sidebar and --roster" in screen(),
                  "missing non-private roster diagnostic")
            return
        registry.mkdir(parents=True, mode=0o700)
        until(lambda: "W desk" in screen(), "scoped Hub row did not render")
        desk_id = next(f'terminal_{p["id"]}' for p in source_terminals if p["title"] == "desk")
        if not enabled:
            assert all(text not in screen() for text in ("Office Leads", "[/] resize"))

            def terminals():
                return {f'terminal_{p["id"]}': (p["tab_id"], p["title"], p["exited"])
                        for p in inventory() if not p["is_plugin"]}

            before = terminals()
            assert sorted((title, exited) for _, title, exited in before.values()) == [
                ("alpha", False), ("desk", False), ("hub", False), ("stale", False)], before
            tab_id = hub_pane["tab_id"]
            action("focus-pane-id", hub_id)
            primary = until(lambda: client_focused(hub_id), "old sidebar was not focused").group(1)
            assert client_rendered.wait(10), "the attached client did not render the agent row"
            os.write(master, b"\r")
            until(lambda: client_focused(desk_id, primary), "no-roster Enter did not focus the local agent")
            assert active() == "source"
            action("focus-pane-id", hub_id)
            until(lambda: client_focused(hub_id, primary), "old sidebar was not refocused for replacement")
            new_id = action("new-pane", "--tab-id", str(tab_id), "--direction", "right",
                            "--name", "hub-office", "--", str(HERE / "pi-agents-pane"),
                            "--scope", "desk", "--interval", "0.25", "--roster", str(roster)).strip()
            assert re.fullmatch(r"terminal_\d+", new_id) and new_id not in before, new_id
            with_both = {**before, new_id: (tab_id, "hub-office", False)}

            def replacement_visible():
                view = action("dump-screen", "--pane-id", new_id)
                return all(text in view for text in ("W desk", "Office Leads", "W alpha"))

            until(replacement_visible, "replacement sidebar did not render both sections")
            if not client_focused(new_id, primary):
                action("focus-pane-id", new_id)
            until(lambda: client_focused(new_id, primary), "replacement sidebar was not focused")
            assert terminals() == with_both
            action("close-pane", "--pane-id", hub_id)
            del with_both[hub_id]
            until(lambda: terminals() == with_both, "explicit close did not remove only the old sidebar")
            until(replacement_visible, "replacement sidebar lost a section after close")
            assert client_focused(new_id, primary)
            return
        def both():
            view = screen()
            return all(text in view for text in ("desk · hub", "W desk", "Office Leads", "W alpha", "S stale", "? missing"))
        until(both, "both sections did not render in the Hub terminal")
        assert active() == "source", action("list-tabs", "--json")
        action("focus-pane-id", hub_id)
        def styled(label, inverted=False):
            return any(label in line and "38;2;167;152;215" in line and
                       (not inverted or "\x1b[7m" in line) for line in screen("--ansi").splitlines())
        until(lambda: styled("W desk", inverted=True) and styled("W alpha"), "shared row palette or Hub selection missing")
        key(108)
        until(lambda: "lead: desk" in screen(), "scoped lead control did not work")
        key(99)
        until(lambda: "Close #" in screen(), "scoped close did not arm")
        key(110)
        until(lambda: "Close cancelled" in screen(), "scoped close did not cancel")
        key(110)
        until(lambda: "Name:" in screen(), "scoped New did not open")
        key(27)
        until(lambda: "New agent cancelled" in screen(), "scoped New did not cancel")
        until(lambda: client_focused(hub_id), "attached client not focused before scoped Enter")
        os.write(master, b"\r")
        until(lambda: client_focused(desk_id), "scoped Enter did not focus the local agent")
        assert active() == "source"
        action("focus-pane-id", hub_id)
        def divider_row():
            return next((i for i, line in enumerate(screen().splitlines(), 1) if "[/] resize" in line), 0)

        start = until(divider_row, "resize hint not visible on divider")
        assert screen().splitlines()[start - 1].startswith("─ [/] resize ─")
        os.write(master, b"[")
        until(lambda: divider_row() == start - 1, "keyboard resize did not move divider up")
        os.write(master, b"]")
        until(lambda: divider_row() == start, "keyboard resize did not move divider down")

        def mouse(button, row, end="M"):
            # Send terminal-global coordinates through the real client, not `action write`.
            return f'\x1b[<{button};{hub_pane["pane_x"] + 3};{hub_pane["pane_y"] + row + 1}{end}'.encode()

        os.write(master, mouse(0, start) + mouse(32, start - 2))
        until(lambda: divider_row() == start - 2, "client PTY drag did not move divider up")
        os.write(master, mouse(32, start) + mouse(0, start, "m"))
        until(lambda: divider_row() == start, "client PTY drag did not move divider down")
        key(*b"\x1b[<32;2;2M[")
        until(lambda: divider_row() == start - 1, "unarmed motion moved the divider")
        key(93)
        until(lambda: divider_row() == start, "divider did not return to its initial row")
        key(*f"\x1b[<0;2;{start}M\x1b[<4;2;{start}m\x1b[<32;2;2M[".encode())
        until(lambda: divider_row() == start - 1, "modifier-bearing release did not disarm the divider")
        key(93)
        until(lambda: divider_row() == start, "divider did not reset after modified release")

        key(9)
        until(lambda: styled("W alpha", inverted=True) and "Enter:jump" in screen(), "Office selection style did not match Hub")
        key(9)
        until(lambda: styled("W desk", inverted=True), "Tab did not return selection to Hub")
        alpha_line = next(i for i, line in enumerate(screen().splitlines(), 1) if "W alpha" in line)
        key(*b"\x1b[<0;2;" + str(alpha_line).encode() + b"M")
        until(lambda: styled("W alpha", inverted=True), "click did not select the Office row")
        assert active() == "source"
        original_cols = hub_pane["pane_columns"]
        resize(master, 27)
        client.send_signal(signal.SIGWINCH)
        until(lambda: next(p["pane_columns"] for p in inventory() if p["id"] == hub_pane["id"]) < original_cols, "pane did not resize")
        until(lambda: all(text in screen() for text in ("W desk", "Office Leads", "W alpha", "Enter:jump")), "narrow redraw lost a section")

        def hub_geometry():
            return next(p for p in inventory() if p["id"] == hub_pane["id"] and not p["is_plugin"])

        resize(master, 27, 18)
        client.send_signal(signal.SIGWINCH)
        until(lambda: hub_geometry()["pane_rows"] < hub_pane["pane_rows"], "sidebar did not become shorter")
        short = hub_geometry()
        # Each wrapped list needs a heading, two row lines, and a footer.
        upper, lower = 5, short["pane_content_rows"] - 1 - 4
        assert upper < lower, short

        def short_split(row):
            view = screen().splitlines()
            return len(view) > row and "[/] resize" in view[row - 1] and "Office Leads" in view[row] and all(
                any(text in line for line in view) for text in ("lead: desk", "W desk", "W alpha"))

        os.write(master, b"[" * 24)
        until(lambda: short_split(upper), "short upper clamp lost a heading or row")
        os.write(master, b"]" * 24)
        until(lambda: short_split(lower), "short lower clamp lost a heading or row")
        assert styled("W alpha", inverted=True)
        resize(master, 27, 17)
        client.send_signal(signal.SIGWINCH)
        until(lambda: hub_geometry()["pane_content_rows"] == 10 and short_split(5),
              "minimum ten-row split did not preserve both lists")
        key(9)
        until(lambda: styled("W desk", inverted=True), "Tab did not return to Hub in the minimum split")
        key(99)
        until(lambda: "Close #" in screen() and short_split(5), "close prompt hid a row in the minimum split")
        key(110)
        until(lambda: "Close cancelled" in screen() and short_split(5), "close cancellation hid a row")
        resize(master, 27, 12)
        client.send_signal(signal.SIGWINCH)
        until(lambda: hub_geometry()["pane_rows"] < short["pane_rows"] and "W desk" in screen() and not divider_row(),
              "too-short layout did not fall back to Hub")
        assert "Office Leads" not in screen()
        print(f'Divider rows: keyboard {start}→{start - 1}→{start}; PTY drag {start}→{start - 2}→{start}; '
              f'narrow {short["pane_content_columns"]}x{short["pane_content_rows"]} clamps to {upper}–{lower}; '
              f'confirmation keeps both rows at 10; Hub only at {hub_geometry()["pane_content_rows"]} content rows.')
        resize(master, 27)
        client.send_signal(signal.SIGWINCH)
        until(lambda: divider_row() and "W alpha" in screen(), "restoring height did not recover both sections")
        key(9)
        until(lambda: styled("W alpha", inverted=True), "Tab did not restore Office selection after resize")
        key(106)
        until(lambda: any("S stale" in line and "\x1b[7m" in line for line in screen("--ansi").splitlines()), "stale row not selected")
        key(13)
        until(lambda: "No verified target" in screen(), "stale target not refused")
        assert active() == "source"
        key(106)
        until(lambda: any("? missing" in line and "\x1b[7m" in line for line in screen("--ansi").splitlines()), "missing row not selected")
        key(13)
        until(lambda: "No verified target" in screen(), "missing target not refused")
        assert active() == "source"
        path = registry / "alpha.json"
        alpha = json.loads(path.read_text())
        key(107, 107)
        until(lambda: styled("W alpha", inverted=True), "live row not selected")
        path.write_text(json.dumps({**alpha, "zellij": {**alpha["zellij"], "sessionName": "other-session"}}))
        until(lambda: "? alpha" in screen() and "no local pane" in screen(), "other-session lead not refused")
        key(13)
        until(lambda: "No verified target" in screen(), "other-session target request did not return a refusal")
        assert active() == "source"
        path.write_text(json.dumps(alpha))
        duplicate = registry / "duplicate.json"
        duplicate.write_text(json.dumps({**alpha, "id": "duplicate"}))
        until(lambda: "B alpha" in screen() and "ambiguous" in screen(), "duplicate lead not refused")
        key(13)
        until(lambda: "No verified target" in screen(), "ambiguous target request did not return a refusal")
        assert active() == "source"
        duplicate.unlink()
        until(lambda: "W alpha" in screen(), "registry refresh did not restore the live row")
        replacement = registry.with_name("next-agents")
        replacement.mkdir(mode=0o700)
        registry.rename(registry.with_name("old-agents"))
        replacement.rename(registry)
        until(lambda: "? alpha" in screen(), "registry replacement not observed")
        path.write_text(json.dumps(alpha))
        until(lambda: styled("W alpha", inverted=True), "refresh did not follow the replacement registry")
        def client_count():
            return len(re.findall(r"^\s*\d+\s+terminal_\d+\b", action("list-clients"), re.M))
        resize(master, 120)
        client.send_signal(signal.SIGWINCH)
        if not client_focused(hub_id):
            action("focus-pane-id", hub_id)
        primary = until(lambda: client_focused(hub_id), "attached fixture client did not focus the Hub").group(1)
        with second_client():
            until(lambda: client_count() == 2, "second client did not attach")
            assert client_focused(hub_id, primary)
            os.write(master, b"\r")
            until(lambda: "Focus this pane with one client" in screen(), "two-client jump not refused")
            assert client_focused(hub_id, primary)
        until(lambda: client_count() == 1, "second client did not detach")
        assert client_focused(hub_id, primary) and active() == "source"
        os.write(master, b"\r")
        until(lambda: active() == "target", "the live lead tab was not selected")
        until(lambda: "Tab jump verified" in screen(), "in-pane jump receipt missing")
    finally:
        try:
            subprocess.run(["zellij", "kill-session", session], cwd=root, env=env, timeout=5,
                           stdout=subprocess.DEVNULL, check=started)
        finally:
            os.close(slave)
            os.close(master)
            if client is not None:
                stop_client(client)


if __name__ == "__main__":
    for enabled, modes in ((False, {}), (True, {"roster_mode": 0o644}),
                           (True, {"roster_dir_mode": 0o755}), (True, {})):
        with tempfile.TemporaryDirectory(prefix="office-leads-test-") as temp:
            fixture(Path(temp), enabled, **modes)
    print("Office Leads: no-roster Enter focus, sidebar-only replacement, roster permission refusals, shared single-terminal layout and styling, scoped controls, narrow resize, refusal cases, registry replacement, two-client refusal, and single-client tab-jump receipt verified")
