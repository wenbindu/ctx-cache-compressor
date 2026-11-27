#!/usr/bin/env python3
"""Start a local service in its own OS session and print only the child PID."""
import os
import subprocess
import sys


if len(sys.argv) != 3:
    raise SystemExit('usage: launch_service.py ABSOLUTE_BINARY LOG_FILE')
binary, log_file = sys.argv[1:]
if not os.path.isabs(binary):
    raise SystemExit('service binary must be an absolute path')
with open(os.devnull, 'rb') as input_file, open(log_file, 'ab', buffering=0) as output_file:
    process = subprocess.Popen([binary], stdin=input_file, stdout=output_file,
                               stderr=subprocess.STDOUT, start_new_session=True,
                               close_fds=True)
print(process.pid, flush=True)
