"""Run a command on a pseudo-terminal and type an answer into it.

The CLI refuses to prompt unless stdin is a real terminal, so a test that answers the
`--public-read` confirmation has to give it one; a pipe would be refused by design.

Usage: python3 pty-run.py <answer> <command> [args...]
The answer is written once the command has printed its prompt (a line containing "?").
Prints everything the command wrote, then exits with the command's exit code.
"""
import os
import pty
import select
import sys
import time

answer = sys.argv[1].encode()
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])

out = b''
sent = False
deadline = time.time() + 20
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if fd in ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:  # Linux raises EIO once the child has exited
            break
        if not chunk:
            break
        out += chunk
    if not sent and b'?' in out:
        os.write(fd, answer)
        sent = True

if time.time() >= deadline:  # never hang the suite on a prompt that was not answered
    os.kill(pid, 9)

_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(out)
sys.exit(os.waitstatus_to_exitcode(status))
