"""Notices a frozen test browser. Every Playwright call has its own time limit, but when the browser itself stops
answering, some calls, like closing a window, wait forever.

python3 web/tests/freeze.py <script> [options] runs one of the scripts here with this guard.
"""
import os
import runpy
import sys
import time
import traceback
from pathlib import Path
from threading import Thread

from playwright._impl._sync_base import SyncBase

FROZEN = 75  # The exit code. tests/pwa-e2e.py then starts the script once more, with a fresh browser.
LIMIT = float(os.getenv('HIRZ_FREEZE_SECONDS', '90'))  # The longest limit of one call in the tests is far below this.


def report(message):
    print(message, flush=True)
    if os.getenv('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
            summary.write(f'```\n{message}\n```\n')


def guard(on_freeze=lambda: os._exit(FROZEN)):
    """From now on, a call that does not return in time says where it stopped, and then `on_freeze` runs."""
    waiting = {}
    original = SyncBase._sync

    def timed(self, coro):
        key = object()
        waiting[key] = (time.monotonic(), sys._getframe(1))
        try:
            return original(self, coro)
        finally:
            del waiting[key]

    def look():
        while True:
            time.sleep(1)
            for started, frame in list(waiting.values()):
                if time.monotonic() - started > LIMIT:
                    own = [line for line in traceback.extract_stack(frame)
                           if 'site-packages' not in line.filename and Path(line.filename).name not in ('freeze.py', 'runpy.py')
                           and not line.filename.startswith('<')]
                    report(f'The test browser froze: no answer for {LIMIT:.0f} s. It stopped here:\n' + ''.join(traceback.format_list(own)))
                    on_freeze()
                    return

    SyncBase._sync = timed
    Thread(target=look, daemon=True).start()


if __name__ == '__main__':
    sys.argv = sys.argv[1:]
    guard()
    runpy.run_path(sys.argv[0], run_name='__main__')
