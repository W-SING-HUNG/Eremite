"""Run only inside the disposable Linux namespace created by isolated-browser.mjs."""
import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading

# No Windows mounts, host network, inherited profile or privileged browser process.
if (sys.platform != "linux" or os.getuid() == 0 or Path("/mnt").exists()
        or {name for _, name in socket.if_nameindex()} != {"lo"}
        or os.getenv("WSL_INTEROP") or Path("/tmp/profile").exists()
        or "microsoft-standard-WSL2" not in os.uname().release
        or Path("/proc/sys/fs/binfmt_misc/WSLInterop").exists()):
    raise RuntimeError("Unsafe browser environment")

output = threading.Lock()


def emit(*values):
    with output:
        print(json.dumps(values, separators=(",", ":")), flush=True)


def receive():
    line = sys.stdin.buffer.readline()
    if not line:
        raise EOFError
    return json.loads(line)


# Bytes crossing stdin/stdout are always bound to a specific fixture connection.
# There is no destination address or generic connect operation in the protocol.
clients = {}
listeners = []


def relay(stream, port):
    key = str(port) + "-" + str(stream.fileno()) + "-" + os.urandom(6).hex()
    clients[key] = stream
    emit("accept", key, port)
    try:
        while data := stream.recv(65536):
            emit("chunk", key, base64.b64encode(data).decode("ascii"))
    except OSError:
        pass
    finally:
        clients.pop(key, None)
        stream.close()
        emit("end", key)


def accept(listener, port):
    while True:
        stream, _ = listener.accept()
        threading.Thread(target=relay, args=(stream, port), daemon=True).start()


def listen(port):
    if type(port) is not int or not 1024 <= port <= 65535 or len(listeners) >= 2:
        raise ValueError("Invalid fixture listener")
    listener = socket.socket()
    listener.bind(("127.0.0.1", port))
    listener.listen()
    listeners.append(listener)
    threading.Thread(target=accept, args=(listener, port), daemon=True).start()
    emit("listening", port)


def read_devtools(stream):
    pending = bytearray()
    while data := os.read(stream, 65536):
        pending.extend(data)
        while (end := pending.find(0)) >= 0:
            emit("devtools", pending[:end].decode("utf8"))
            del pending[:end+1]
    os._exit(0)


def run():
    with open("/chrome/chrome", "rb") as binary:
        if hashlib.file_digest(binary, "sha256").hexdigest() != "3b144b923d30801b61554fb2fd27a70a3811450d0e3e2c1b4451d472c031c662":
            raise RuntimeError("Unverified Chrome for Testing executable")
    pin = sys.argv[1]
    if len(base64.b64decode(pin, validate=True)) != 32:
        raise ValueError("Invalid fixture certificate fingerprint")
    # A real, private X server supplies a fine pointer and keyboard. Linux
    # headless mode otherwise reports pointer:none and uses a different layout.
    if os.getenv("WAYLAND_DISPLAY"):
        if not Path("/run/eremite/wayland-0").is_socket():
            raise RuntimeError("WSLg display unavailable")
        os.mkdir("/tmp/xdg", 0o700)
        os.environ["XDG_RUNTIME_DIR"] = "/tmp/xdg"
        display = ["--ozone-platform=wayland", "--window-size=1366,900", "--disable-background-mode"]
    else:
        read_fd, write_fd = os.pipe()
        subprocess.Popen(
            ["/usr/bin/Xvfb", "-displayfd", str(write_fd), "-screen", "0", "1920x1080x24", "-nolisten", "tcp"],
            stdin=subprocess.DEVNULL, stdout=sys.stderr, pass_fds=(write_fd,))
        os.close(write_fd)
        with os.fdopen(read_fd) as response:
            os.environ["DISPLAY"] = ":" + str(int(response.readline()))
        display = ["--ozone-platform=x11"]
    # Chrome's remote-debugging-pipe uses descriptors 3 and 4, never a TCP port.
    incoming, writer = os.pipe()
    reader, outgoing = os.pipe()
    if os.fork() == 0:
        os.dup2(incoming, 3, inheritable=True)
        os.set_inheritable(3, True)
        os.dup2(outgoing, 4, inheritable=True)
        os.dup2(2, 1)
        os.close(0)
        os.execv("/chrome/chrome", [
            "/chrome/chrome", *display, "--remote-debugging-pipe",
            "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
            "--ignore-certificate-errors-spki-list=" + pin, "--user-data-dir=/tmp/profile",
            "--disable-dev-shm-usage", "about:blank",
        ])
    os.close(incoming)
    os.close(outgoing)
    threading.Thread(target=read_devtools, args=(reader,), daemon=True).start()
    emit("ready", os.getuid())
    with os.fdopen(writer, "wb") as pipe:
        while True:
            op, *args = receive()
            if op == "devtools":
                pipe.write(args[0].encode("utf8") + b"\0")
                pipe.flush()
            elif op == "listen":
                listen(*args)
            elif op in ("chunk", "end"):
                stream = clients.get(args[0])
                if stream:
                    try:
                        if op == "end":
                            stream.shutdown(socket.SHUT_RDWR)
                        else:
                            stream.sendall(base64.b64decode(args[1], validate=True))
                    except OSError:
                        pass
            else:
                raise ValueError("Unexpected operation")


try:
    run()
except EOFError:
    pass
