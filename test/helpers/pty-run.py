"""Run a command on a pseudo-terminal and type answers into it.

The CLI refuses to prompt unless stdin is a real terminal, so a test that answers a prompt
(the `--public-read` confirmation, the login password, the two-factor code) has to give it
one; a pipe would be refused by design.

Usage:
  python3 pty-run.py <answer> <command> [args...]
      The answer is written once the command has printed its prompt (a line containing "?").
  python3 pty-run.py --script <json> <command> [args...]
      <json> is a list of [prompt text, answer] pairs. Each answer is written once its prompt
      text appears in the output after the previous prompt's text, in order.
Prints everything the command wrote, then exits with the command's exit code.
"""
import json
import os
import pty
import select
import sys
import time

scripted = sys.argv[1] == '--script'
if scripted:
    steps = [(p.encode(), a.encode()) for p, a in json.loads(sys.argv[2])]
    argv = sys.argv[3:]
else:
    steps = [(b'?', sys.argv[1].encode())]
    argv = sys.argv[2:]

pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)

out = b''
pos = 0  # output before this offset belongs to prompts already answered
step = 0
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
    if step < len(steps):
        at = out.find(steps[step][0], pos)
        if at >= 0:
            if scripted:
                time.sleep(0.1)  # let the prompt finish drawing before typing into it
            os.write(fd, steps[step][1])
            pos = at + len(steps[step][0])
            step += 1

if time.time() >= deadline:  # never hang the suite on a prompt that was not answered
    os.kill(pid, 9)

_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(out)
sys.exit(os.waitstatus_to_exitcode(status))
