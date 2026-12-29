#!/usr/bin/env python3
"""
Interactive LINE Creators Market Login Daemon & Session Relay.
Maintains live QR code and status for the Cowork Portal (/line-login.html).
Saves authenticated cookies to ~/.priv/line_creators_cookies.json.

Every location comes from configuration, never from source:
  COWORK_PORTAL_PAGES     page-plugin root (default ~/.cowork/portal-pages); runtime
                          files (qr.png, status.json, log.txt) go to
                          <root>/line-login/line-login/, served by the cowork server.
  COWORK_CONFIG           cowork config (default ~/.cowork/config.json); its
                          paths.artifacts locates the page's request channel
                          (/api/artifacts/line-login/* -> <artifacts>/line-login/).
  LINE_LOGIN_REQUEST_DIR  override that request dir.
  LINE_COOKIES_FILE       where to save the session cookies.
  LINE_CREATOR_MYPAGE     Creators Market page opened for login and after it
                          (default https://creator.line.me/my/).
  LINE_LOGIN_ON_SUCCESS   optional command run after a successful login (split
                          shell-style, no shell); it gets LINE_COOKIES_FILE in env.
"""

import os
import sys
import time
import json
import re
import shlex
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping, Optional

COWORK_ROOT = Path(__file__).resolve().parents[1]


@dataclass(frozen=True)
class Paths:
    public_dir: Path
    request_dir: Path
    cookies_file: Path
    on_success: Optional[str]


def _expand(path: str, env: Mapping[str, str]) -> Path:
    if path == '~' or path.startswith('~/'):
        home = env.get('HOME') or str(Path.home())
        path = home + path[1:]
    return Path(path)


def _artifacts_root(env: Mapping[str, str]) -> Path:
    """Same rule as the server (server/src/config.ts): paths.artifacts, relative to the repo."""
    cfg_path = _expand(env.get('COWORK_CONFIG', '~/.cowork/config.json'), env)
    try:
        configured = json.loads(cfg_path.read_text(encoding='utf-8')).get('paths', {}).get('artifacts')
    except (OSError, ValueError, AttributeError):
        configured = None
    root = _expand(configured or './artifacts', env)
    return root if root.is_absolute() else (COWORK_ROOT / root).resolve()


def resolve_paths(env: Mapping[str, str] = os.environ) -> Paths:
    portal_pages = _expand(env.get('COWORK_PORTAL_PAGES', '~/.cowork/portal-pages'), env)
    request_dir = env.get('LINE_LOGIN_REQUEST_DIR')
    return Paths(
        public_dir=portal_pages / 'line-login' / 'line-login',
        request_dir=_expand(request_dir, env) if request_dir else _artifacts_root(env) / 'line-login',
        cookies_file=_expand(env.get('LINE_COOKIES_FILE', '~/.priv/line_creators_cookies.json'), env),
        on_success=env.get('LINE_LOGIN_ON_SUCCESS') or None,
    )


def run_on_success_hook(command: Optional[str], cookies_file: Path) -> Optional[subprocess.Popen]:
    """Start the configured post-login command, if any. Returns the process."""
    if not command:
        return None
    return subprocess.Popen(shlex.split(command), env={**os.environ, 'LINE_COOKIES_FILE': str(cookies_file)})


PATHS = resolve_paths()
PUBLIC_DIR = PATHS.public_dir
REQUEST_DIR = PATHS.request_dir
CANONICAL_COOKIES = PATHS.cookies_file

# Your Creators Market page (e.g. https://creator.line.me/my/<creator-id>/sticker/).
MYPAGE = os.environ.get('LINE_CREATOR_MYPAGE', 'https://creator.line.me/my/')
SCAN_HINT = '請開啟智慧手機版LINE中的行動條碼掃描器'

def log(*args):
    msg = time.strftime('%Y-%m-%d %H:%M:%S ') + ' '.join(str(a) for a in args)
    print(msg, flush=True)
    with open(PUBLIC_DIR / 'log.txt', 'a', encoding='utf-8') as f:
        f.write(msg + '\n')

def write_status(status, pin=None, countdown=None, qr_age=0, detail=""):
    data = {
        "status": status,
        "pin": pin,
        "countdown": countdown,
        "qr_age": qr_age,
        "updated_at": time.strftime('%H:%M:%S'),
        "detail": detail,
        "log": detail
    }
    # Write JSON to the page plugin dir and the page's request dir
    for d in [PUBLIC_DIR, REQUEST_DIR]:
        try:
            tmp = d / 'status.json.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            os.replace(tmp, d / 'status.json')
        except Exception as e:
            pass

    # Legacy text status format for backward compatibility
    txt = f"{status} {time.strftime('%H:%M:%S')} qr_age={qr_age}\n"
    if pin:
        txt += f"\n{pin}\n"
    if countdown:
        txt += f"剩餘時間 {countdown}\n"
    if detail:
        txt += f"\n{detail}\n"

    try:
        with open(PUBLIC_DIR / 'status.txt', 'w', encoding='utf-8') as f:
            f.write(txt)
    except Exception:
        pass

def save_qr_image(page):
    tmp_path = PUBLIC_DIR / 'qr.tmp.png'
    try:
        page.screenshot(path=str(tmp_path))
        os.replace(tmp_path, PUBLIC_DIR / 'qr.png')
    except Exception as e:
        log('Error capturing QR screenshot:', e)

def check_manual_refresh():
    candidates = [
        REQUEST_DIR / 'refresh_req.txt',
        PUBLIC_DIR / 'refresh_req.txt',
    ]
    requested = False
    for p in candidates:
        if p.exists():
            try:
                p.unlink()
                requested = True
            except Exception:
                pass
    return requested

def open_qr_page(page):
    log('Navigating to LINE Creators MyPage...')
    page.goto(MYPAGE, wait_until='networkidle')
    page.wait_for_timeout(2000)
    login_btn = page.locator('a:has-text("透過行動條碼登入")')
    if login_btn.count():
        login_btn.first.click()
        page.wait_for_timeout(4000)
    log('QR page ready:', page.url[:90])
    save_qr_image(page)
    return time.time()

def on_login_success(ctx, page):
    log('LOGIN SUCCESS! Current URL:', page.url[:120])
    page.goto(MYPAGE, wait_until='networkidle')
    cookies = ctx.cookies()

    # Save to canonical persistent location
    with open(CANONICAL_COOKIES, 'w', encoding='utf-8') as f:
        json.dump(cookies, f, indent=2)
    log('Saved cookies to canonical path:', CANONICAL_COOKIES)

    page.screenshot(path=str(PUBLIC_DIR / 'login_done.png'))

    write_status('LOGGED_IN', detail="LINE Creators Market 登入成功！Session 已就緒。")

    if PATHS.on_success:
        log('Running LINE_LOGIN_ON_SUCCESS hook:', PATHS.on_success)
        try:
            run_on_success_hook(PATHS.on_success, CANONICAL_COOKIES)
        except Exception as e:
            log('Error starting LINE_LOGIN_ON_SUCCESS hook:', e)

def main():
    from playwright.sync_api import sync_playwright

    for d in (PUBLIC_DIR, REQUEST_DIR, CANONICAL_COOKIES.parent):
        d.mkdir(parents=True, exist_ok=True)

    log('=== Starting LINE Login Service ===')
    log('page dir:', PUBLIC_DIR, '| request dir:', REQUEST_DIR)
    write_status('WAITING_SCAN', detail="正在啟動 Chromium 與載入登入頁面…")

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        ctx = browser.new_context(
            locale='zh-TW',
            viewport={'width': 900, 'height': 1100},
            user_agent='Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
        )
        page = ctx.new_page()

        shown_time = open_qr_page(page)
        start_time = time.time()

        while time.time() - start_time < 86400:  # run up to 24h
            try:
                body = page.inner_text('body')

                # Check if logged in
                if page.url.startswith('https://creator.line.me') and '透過行動條碼登入' not in body:
                    on_login_success(ctx, page)
                    break

                # Check if error page
                if '暫時無法登入' in body or '前往登入畫面' in body:
                    log('Error page detected -> reopening QR...')
                    shown_time = open_qr_page(page)
                    continue

                # Check for 4-digit PIN verification code
                pin_match = re.search(r'^\s*(\d{4,6})\s*$', body, re.M)
                time_match = re.search(r'剩餘時間\s*([\d:]+)', body)

                qr_age = int(time.time() - shown_time)
                manual_req = check_manual_refresh()

                if pin_match:
                    pin = pin_match.group(1)
                    countdown = time_match.group(1) if time_match else None
                    write_status('PIN_REQUIRED', pin=pin, countdown=countdown, qr_age=qr_age, detail=f"請在手機 LINE 輸入認證碼 {pin}")
                    save_qr_image(page)
                else:
                    if manual_req or (SCAN_HINT in body and qr_age > 150):
                        log('Regenerating QR code (manual=' + str(manual_req) + ', age=' + str(qr_age) + ')...')
                        refresh_btn = page.locator('text=更新行動條碼')
                        if refresh_btn.count() and refresh_btn.first.is_visible():
                            refresh_btn.first.click()
                            page.wait_for_timeout(2500)
                            log('Regenerated QR via button')
                        else:
                            open_qr_page(page)
                        shown_time = time.time()
                        qr_age = 0
                        body = page.inner_text('body')

                    save_qr_image(page)
                    write_status('WAITING_SCAN', qr_age=qr_age, detail=body[:400])

            except Exception as e:
                log('Loop error:', repr(e)[:180])
                page.wait_for_timeout(3000)
                try:
                    shown_time = open_qr_page(page)
                except Exception:
                    pass

            page.wait_for_timeout(2500)

        browser.close()
    log('=== LINE Login Service Ended ===')

if __name__ == '__main__':
    main()
