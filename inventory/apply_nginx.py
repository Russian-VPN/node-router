"""Installed only as source in the local panel. Sent over stdin for confirmed changes."""
import fcntl
import os
from pathlib import Path
import subprocess
import tempfile


def update(path, expected, content, run):
    def replace(value):
        if value is None:
            path.unlink(missing_ok=True)
            return
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
            tmp.write(value.encode())
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name, path)

    if path.is_symlink():
        return 'conflict'
    previous = path.read_text() if path.exists() else None
    if previous != expected:
        return 'conflict'
    if previous == content:
        return 'unchanged'
    replace(content)
    try:
        run(['nginx','-t'])
        run(['systemctl','reload','nginx'])
    except Exception:
        replace(previous)
        try:
            run(['nginx','-t'])
            run(['systemctl','reload','nginx'])
            return 'restored'
        except Exception:
            return 'unknown'
    return 'applied'


def execute(expected, content):
    def run(args):
        subprocess.run(args, check=True, timeout=12, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    with open('/run/node-router-web.lock','a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        print(update(Path('/etc/nginx/conf.d/90-node-router.conf'), expected, content, run))
