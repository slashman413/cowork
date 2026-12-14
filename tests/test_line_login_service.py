"""Tests for scripts/line_login_service.py path resolution.

The relay used to pin one sticker task's artifact dir (artifacts/<uuid>) as a
status/QR mirror and as the location of a post-login hook. Every location is
now derived from configuration: COWORK_PORTAL_PAGES for the page plugin,
the cowork config's paths.artifacts for the page's request channel, and
optional env vars for the cookie file and the post-login hook.
Runs offline; Playwright is never started.
"""

import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "scripts"))
import line_login_service as svc  # noqa: E402  (repo-local script, not a package)


def _env(tmp_path, **extra):
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"paths": {"artifacts": str(tmp_path / "arts")}}))
    env = {"HOME": str(tmp_path), "COWORK_CONFIG": str(cfg), "COWORK_PORTAL_PAGES": str(tmp_path / "pages")}
    env.update(extra)
    return env


def test_import_has_no_side_effects_and_no_task_dir():
    assert not hasattr(svc, "TASK_DIR")


def test_paths_come_from_portal_pages_and_cowork_config(tmp_path):
    p = svc.resolve_paths(_env(tmp_path))
    assert p.public_dir == tmp_path / "pages" / "line-login" / "line-login"
    # the page POSTs to /api/artifacts/line-login/* -> <paths.artifacts>/line-login
    assert p.request_dir == tmp_path / "arts" / "line-login"
    assert p.cookies_file == tmp_path / ".priv" / "line_creators_cookies.json"
    assert p.on_success is None


def test_relative_artifacts_path_resolves_against_repo_root(tmp_path):
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"paths": {"artifacts": "./artifacts"}}))
    p = svc.resolve_paths({"HOME": str(tmp_path), "COWORK_CONFIG": str(cfg)})
    assert p.request_dir == svc.COWORK_ROOT / "artifacts" / "line-login"


def test_missing_config_falls_back_to_repo_artifacts(tmp_path):
    p = svc.resolve_paths({"HOME": str(tmp_path), "COWORK_CONFIG": str(tmp_path / "nope.json")})
    assert p.request_dir == svc.COWORK_ROOT / "artifacts" / "line-login"
    assert p.public_dir == tmp_path / ".cowork" / "portal-pages" / "line-login" / "line-login"


def test_env_overrides(tmp_path):
    p = svc.resolve_paths(_env(
        tmp_path,
        LINE_LOGIN_REQUEST_DIR=str(tmp_path / "req"),
        LINE_COOKIES_FILE=str(tmp_path / "c.json"),
        LINE_LOGIN_ON_SUCCESS="/bin/true --flag",
    ))
    assert p.request_dir == tmp_path / "req"
    assert p.cookies_file == tmp_path / "c.json"
    assert p.on_success == "/bin/true --flag"


def test_on_success_hook_runs_configured_command_with_cookie_path(tmp_path):
    out = tmp_path / "hook.out"
    script = tmp_path / "hook.sh"
    script.write_text('#!/bin/sh\necho "$LINE_COOKIES_FILE" > "$1"\n')
    script.chmod(0o755)
    proc = svc.run_on_success_hook(f"{script} {out}", tmp_path / "c.json")
    assert proc is not None and proc.wait(timeout=10) == 0
    assert out.read_text().strip() == str(tmp_path / "c.json")


def test_no_hook_configured_runs_nothing(tmp_path):
    assert svc.run_on_success_hook(None, tmp_path / "c.json") is None
