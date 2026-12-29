#!/usr/bin/env bash
# chat-config-migrate.sh: copy the chat integrations (Teams, LINE, Telegram,
# Discord) from this Cowork server to another one.
#
#   chat-config-migrate.sh export <bundle.tgz> [--providers line,discord]
#   chat-config-migrate.sh import <bundle.tgz> [--workspace <id>] [--force] [--dry-run] [--restart]
#   chat-config-migrate.sh push   <ssh-host>   [--providers …] [--workspace <id>] [--force] [--dry-run] [--restart]
#
# export  Writes a mode-0600 tar.gz with the selected providers' blocks from
#         chat.json plus every secret file they name with `<field>File`. Secret
#         file references are rewritten to ~/.priv/<name>. Host-specific state
#         is left out: chat-state.json (links to this server's tasks, outbox,
#         dedupe keys), stateFile and dashboardUrl. The bundle holds live
#         credentials, so move it like a password and delete it afterwards.
# import  Merges the bundle into this host's chat.json and ~/.priv. Provider
#         blocks not in the bundle are left untouched. Existing chat.json and
#         any secret file that is replaced are backed up first. It refuses to
#         replace a provider block or secret file that differs from the bundle
#         unless --force is given. Each imported provider's workspaceId is
#         checked against this server's /api/workspaces. Use --workspace to point
#         chat tasks at a workspace that exists here.
#         --restart queues deploy/redeploy-server-when-idle.sh --no-build, so a
#         running task is not killed.
# push    export + scp + remote import in one step. The target does not need
#         this script: it is sent over ssh. The bundle is removed on both sides.
#
# Env: COWORK_CHAT_CONFIG (default: chat.json beside $COWORK_CONFIG, else
#      ~/.cowork/chat.json, as the server does), COWORK_PRIV_DIR (default ~/.priv),
#      COWORK_API_URL (default http://localhost:6868), COWORK_API_KEY (default:
#      config.json server.apiKey, else the api-key file beside config.json),
#      COWORK_REPO (for --restart; default: the repo this script lives in, then
#      ~/workspace/cowork).
#
# After importing, the bots still deliver to the old server's public URL.
# Each provider sends webhooks to exactly one URL, so repoint them (the import
# prints the list) and turn the provider off on the old server. Telegram in poll
# mode must run on one server only.
set -euo pipefail

usage() { sed -n '2,8p' "${BASH_SOURCE[0]}" 2>/dev/null | sed 's/^# \{0,1\}//' >&2 || true; exit 2; }

cmd="${1:-}"; [[ -n "$cmd" ]] || usage
shift
target="${1:-}"; [[ -n "$target" ]] || usage
shift

if [[ "$cmd" == "push" ]]; then
  export_args=(); import_args=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --providers|--workspace)
        [[ -n "${2:-}" ]] || { echo "ERROR: $1 needs a value" >&2; exit 2; }
        if [[ "$1" == --providers ]]; then export_args+=("$1" "$2"); else import_args+=("$1" "$2"); fi
        shift 2 ;;
      --force|--dry-run|--restart) import_args+=("$1"); shift ;;
      *) echo "ERROR: unknown option $1" >&2; exit 2 ;;
    esac
  done
  self="${BASH_SOURCE[0]}"
  local_tmp="$(umask 077; mktemp -t cowork-chat-bundle.XXXXXX.tgz)"
  remote_tmp=""
  cleanup() {
    rm -f "$local_tmp"
    if [[ -n "$remote_tmp" ]]; then ssh -n "$target" "rm -f $(printf '%q' "$remote_tmp")" || true; fi
  }
  trap cleanup EXIT
  bash "$self" export "$local_tmp" ${export_args[@]+"${export_args[@]}"}
  remote_tmp="$(ssh -n "$target" 'umask 077; mktemp -t cowork-chat-bundle.XXXXXX.tgz')"
  [[ "$remote_tmp" == /* ]] || { echo "ERROR: could not create a temp file on $target" >&2; exit 1; }
  scp -q "$local_tmp" "$target:$remote_tmp"
  # The script goes over stdin; the bundle is already a file on the target.
  # ssh hands one string to the remote shell, so quote every argument for it.
  remote_cmd="bash -s -- import $(printf '%q' "$remote_tmp")"
  for a in ${import_args[@]+"${import_args[@]}"}; do remote_cmd+=" $(printf '%q' "$a")"; done
  ssh "$target" "$remote_cmd" < "$self"
  exit 0
fi

[[ "$cmd" == "export" || "$cmd" == "import" ]] || usage
command -v python3 >/dev/null || { echo "ERROR: python3 is required" >&2; exit 2; }

repo_guess=""
if [[ -f "${BASH_SOURCE[0]:-}" ]]; then
  repo_guess="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd || true)"
fi

set +e
python3 - "$cmd" "$target" "$@" <<'PY'
import datetime, io, json, os, re, socket, sys, tarfile, tempfile, urllib.error, urllib.request

PROVIDERS = ('teams', 'line', 'telegram', 'discord')
SECRET_FILE_FIELDS = {
    'teams': ('appId', 'appPassword', 'tenantId'),
    'line': ('channelSecret', 'channelAccessToken'),
    'telegram': ('botToken', 'webhookSecret'),
    'discord': ('applicationId', 'publicKey', 'botToken'),
}
WEBHOOK_STEP = {
    'teams': 'Teams Developer Portal (or Azure Bot) > Configure > Messaging endpoint: https://<new public host>/hooks/chat/teams',
    'line': 'LINE Developers Console > Messaging API > Webhook URL: https://<new public host>/hooks/chat/line, then Verify',
    'discord': 'Discord Developer Portal > General Information > Interactions Endpoint URL: https://<new public host>/hooks/chat/discord',
    'telegram': 'Telegram poll mode: turn telegram off on the old server first (only one server may poll a bot)',
}
HOME = os.path.expanduser('~')
_CFG = re.sub(r'^~', HOME, os.environ.get('COWORK_CONFIG') or os.path.join(HOME, '.cowork', 'config.json'))
CONFIG = _CFG
# Same lookup as server/src/chat/config.ts chatConfigPath().
CHAT = os.environ.get('COWORK_CHAT_CONFIG') or os.path.join(os.path.dirname(_CFG), 'chat.json')
PRIV = os.environ.get('COWORK_PRIV_DIR') or os.path.join(HOME, '.priv')
API = (os.environ.get('COWORK_API_URL') or 'http://localhost:6868').rstrip('/')
STAMP = datetime.datetime.now().strftime('%Y%m%d-%H%M%S-%f')
NAME_RE = re.compile(r'^(?!\.+$)[A-Za-z0-9._-]{1,128}$')


def die(msg, code=1):
    print('ERROR: ' + msg, file=sys.stderr)
    sys.exit(code)


def expand(p):
    return re.sub(r'^~(?=/|$)', HOME, p.strip())


def priv_ref(name):
    """How chat.json names a secret written to PRIV: ~/… when under HOME."""
    full = os.path.join(os.path.abspath(PRIV), name)
    home = os.path.abspath(HOME)
    return '~' + full[len(home):] if full.startswith(home + os.sep) else full


def write_private(path, data, mode=0o600):
    d = os.path.dirname(path) or '.'
    fd, tmp = tempfile.mkstemp(prefix='.migrate-', dir=d)
    with os.fdopen(fd, 'wb') as f:
        f.write(data)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def parse_opts(argv, allowed):
    opts = {'providers': None, 'workspace': None, 'force': False, 'dry_run': False, 'restart': False}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a not in allowed:
            die(f'unknown option {a}', 2)
        if a in ('--providers', '--workspace'):
            if i + 1 >= len(argv) or not argv[i + 1]:
                die(f'{a} needs a value', 2)
            v = argv[i + 1]
            if a == '--providers':
                opts['providers'] = [x.strip() for x in v.split(',') if x.strip()]
                bad = [x for x in opts['providers'] if x not in PROVIDERS]
                if bad:
                    die(f'unknown provider(s): {", ".join(bad)} (use {", ".join(PROVIDERS)})', 2)
            else:
                opts['workspace'] = v.strip()
            i += 2
        else:
            opts[a[2:].replace('-', '_')] = True
            i += 1
    return opts


def do_export(out, argv):
    opts = parse_opts(argv, ('--providers',))
    if not os.path.exists(CHAT):
        die(f'{CHAT} not found; nothing to export')
    cfg = json.load(open(CHAT))
    all_p = cfg.get('providers') or {}
    names = opts['providers'] or [p for p in PROVIDERS if isinstance(all_p.get(p), dict)]
    if not names:
        die('chat.json has no provider blocks to export')
    top_ws = cfg.get('workspaceId')
    out_cfg = {'providers': {}}
    for k in ('reconcileMs', 'excerptChars', 'enabled'):
        if k in cfg:
            out_cfg[k] = cfg[k]
    files = {}  # bundle name -> bytes
    for p in names:
        block = all_p.get(p)
        if not isinstance(block, dict):
            die(f'provider {p} is not in {CHAT}')
        block = json.loads(json.dumps(block))
        if top_ws and not block.get('workspaceId'):
            block['workspaceId'] = top_ws  # keep the effective workspace with the block
        for field in SECRET_FILE_FIELDS[p]:
            ref = block.get(field + 'File')
            if not isinstance(ref, str) or not ref.strip():
                continue
            src = expand(ref)
            try:
                data = open(src, 'rb').read()
            except OSError as e:
                die(f'{p}.{field}File {src}: {e.strerror}')
            if not data.strip():
                die(f'{p}.{field}File {src} is empty')
            name = os.path.basename(src)
            if not NAME_RE.match(name):
                die(f'{p}.{field}File: unsupported file name {name!r}')
            if name in files and files[name] != data:
                die(f'two different secret files are both named {name}; rename one first')
            files[name] = data
            block[field + 'File'] = '~/.priv/' + name
        out_cfg['providers'][p] = block
    manifest = {
        'kind': 'cowork-chat-bundle', 'version': 1,
        'createdAt': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'),
        'sourceHost': socket.gethostname(), 'providers': names, 'secretFiles': sorted(files),
    }
    old = os.umask(0o077)
    try:
        with tarfile.open(out, 'w:gz') as tar:
            def add(name, data):
                ti = tarfile.TarInfo(name)
                ti.size, ti.mode, ti.mtime = len(data), 0o600, int(datetime.datetime.now().timestamp())
                tar.addfile(ti, io.BytesIO(data))
            add('manifest.json', (json.dumps(manifest, indent=2) + '\n').encode())
            add('chat.json', (json.dumps(out_cfg, indent=2, ensure_ascii=False) + '\n').encode())
            for name, data in sorted(files.items()):
                add('priv/' + name, data)
    finally:
        os.umask(old)
    os.chmod(out, 0o600)
    print(f'Exported {", ".join(names)} with {len(files)} secret file(s) to {out} (mode 600).')
    print('It holds live credentials: copy it like a password and delete it after importing.')


def read_bundle(path):
    try:
        tar = tarfile.open(path, 'r:gz')
    except (OSError, tarfile.TarError) as e:
        die(f'cannot open bundle {path}: {e}')
    members = {}
    with tar:
        for m in tar.getmembers():
            n = m.name
            ok = n in ('manifest.json', 'chat.json') or (n.startswith('priv/') and NAME_RE.match(n[5:] or ''))
            if not ok or not m.isfile():
                die(f'bundle has an unexpected entry {n!r}; refusing to import')
            members[n] = tar.extractfile(m).read()
    if 'manifest.json' not in members or 'chat.json' not in members:
        die('bundle is missing manifest.json or chat.json')
    man = json.loads(members['manifest.json'])
    if man.get('kind') != 'cowork-chat-bundle' or man.get('version') != 1:
        die('not a version-1 cowork chat bundle')
    return man, json.loads(members['chat.json']), {n[5:]: d for n, d in members.items() if n.startswith('priv/')}


def api_key():
    """Same sources as the server: config.json server.apiKey, else api-key beside it."""
    if os.environ.get('COWORK_API_KEY'):
        return os.environ['COWORK_API_KEY'].strip()
    try:
        k = (json.load(open(CONFIG)).get('server') or {}).get('apiKey')
        if isinstance(k, str) and k.strip():
            return k.strip()
    except (OSError, ValueError, AttributeError):
        pass
    try:
        return open(os.path.join(os.path.dirname(CONFIG), 'api-key')).read().strip()
    except OSError:
        return ''


def target_workspaces():
    """(workspaces, None) from the server on this host, or (None, reason)."""
    key = api_key()
    headers = {'x-api-key': key} if key else {}
    try:
        req = urllib.request.Request(API + '/api/workspaces', headers=headers)
        with urllib.request.urlopen(req, timeout=5) as r:
            data = json.load(r)
        return {w['id']: w.get('name') or w.get('title') or '' for w in data if isinstance(w, dict) and 'id' in w}, None
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            return None, f'{API} refused the API key (HTTP {e.code}); set COWORK_API_KEY'
        return None, f'{API}/api/workspaces answered HTTP {e.code}'
    except Exception as e:
        return None, f'{API} is not reachable ({type(e).__name__}); is the server running? Set COWORK_API_URL if it listens elsewhere'


def do_import(bundle, argv):
    opts = parse_opts(argv, ('--workspace', '--force', '--dry-run', '--restart'))
    man, bcfg, files = read_bundle(bundle)
    names = [p for p in man.get('providers', []) if p in PROVIDERS and p in (bcfg.get('providers') or {})]
    if not names:
        die('bundle holds no provider blocks')
    cfg = json.load(open(CHAT)) if os.path.exists(CHAT) else {}
    if not isinstance(cfg, dict):
        die(f'{CHAT} must hold a JSON object')
    if not isinstance(cfg.get('providers'), dict):
        cfg['providers'] = {}
    providers = cfg['providers']
    incoming = {p: json.loads(json.dumps(bcfg['providers'][p])) for p in names}
    if opts['workspace']:
        for b in incoming.values():
            b['workspaceId'] = opts['workspace']
    for p, b in incoming.items():
        for field in SECRET_FILE_FIELDS[p]:
            ref = b.get(field + 'File')
            if isinstance(ref, str) and ref.startswith('~/.priv/') and ref[8:] in files:
                b[field + 'File'] = priv_ref(ref[8:])

    problems = []
    # Workspace check: a chat task must land in a workspace this server has.
    ws, why = target_workspaces()
    wanted = sorted({b.get('workspaceId') for b in incoming.values() if b.get('workspaceId')})
    if ws is None:
        print(f'WARNING: could not list workspaces: {why}. workspaceId(s) {", ".join(wanted) or "(none)"} not checked.')
    else:
        missing = [w for w in wanted if w not in ws]
        if missing:
            avail = '\n'.join(f'    {i}  {n}' for i, n in ws.items()) or '    (none)'
            problems.append(f'workspace {", ".join(missing)} does not exist on this server. Rerun with --workspace <id>; available:\n{avail}')

    # Provider blocks that would be replaced.
    for p, b in incoming.items():
        cur = providers.get(p)
        if isinstance(cur, dict) and cur != b and not opts['force']:
            problems.append(f'providers.{p} already exists here and differs from the bundle (use --force to replace it; a backup is kept)')

    # Secret files that would be replaced.
    writes = []
    for name, data in sorted(files.items()):
        dst = os.path.join(PRIV, name)
        if os.path.exists(dst):
            same = open(dst, 'rb').read() == data
            if same:
                continue
            if not opts['force']:
                problems.append(f'{dst} exists with different content (use --force to replace it; a backup is kept)')
        writes.append((dst, data))

    if cfg.get('enabled') is False:
        print(f'WARNING: chat is switched off here ("enabled": false in {CHAT}); providers stay off until you change it.')
    if problems:
        for m in problems:
            print('ERROR: ' + m, file=sys.stderr)
        sys.exit(3)

    print(f'Bundle from {man.get("sourceHost")} ({man.get("createdAt")}): {", ".join(names)}')
    for dst, _ in writes:
        print(('would write ' if opts['dry_run'] else 'write ') + dst)
    for p in names:
        state = '' if p not in providers else (' (unchanged)' if providers[p] == incoming[p] else ' (replacing)')
        print(('would set ' if opts['dry_run'] else 'set ') + f'providers.{p}' + state)
    if opts['dry_run']:
        print('Dry run: nothing changed.')
        return

    os.makedirs(PRIV, mode=0o700, exist_ok=True)
    for dst, data in writes:
        if os.path.exists(dst):
            bak = f'{dst}.before-import-{STAMP}'
            os.replace(dst, bak)
            os.chmod(bak, 0o600)
        write_private(dst, data)
    os.makedirs(os.path.dirname(CHAT), mode=0o700, exist_ok=True)
    if os.path.exists(CHAT):
        bak = f'{CHAT}.before-import-{STAMP}'
        write_private(bak, open(CHAT, 'rb').read())
        print('backup ' + bak)
    for p, b in incoming.items():
        providers[p] = b
    for k in ('reconcileMs', 'excerptChars'):
        if k in bcfg and k not in cfg:
            cfg[k] = bcfg[k]
    write_private(CHAT, (json.dumps(cfg, indent=2, ensure_ascii=False) + '\n').encode())
    print(f'Updated {CHAT}: providers now {", ".join(providers)}')
    print('\nNext, so messages reach this server:')
    for p in names:
        print(f'  - {p}: {WEBHOOK_STEP[p]}')
    print('  - On the old server, set "enabled": false for each moved provider and restart it when idle.')
    print('  - Run `whoami` in each chat app. The allowlists came over unchanged.')


cmd, target, argv = sys.argv[1], sys.argv[2], sys.argv[3:]
if cmd == 'export':
    do_export(target, argv)
else:
    do_import(target, argv)
PY
rc=$?
set -e
[[ $rc -eq 0 ]] || exit $rc

if [[ "$cmd" == "import" ]]; then
  restart=0; dry=0
  for a in "$@"; do
    [[ "$a" == "--restart" ]] && restart=1
    [[ "$a" == "--dry-run" ]] && dry=1
  done
  if [[ $restart -eq 1 && $dry -eq 0 ]]; then
    repo="${COWORK_REPO:-}"
    [[ -n "$repo" ]] || { [[ -n "$repo_guess" && -x "$repo_guess/deploy/redeploy-server-when-idle.sh" ]] && repo="$repo_guess"; } || true
    [[ -n "$repo" ]] || repo="$HOME/workspace/cowork"
    if [[ -x "$repo/deploy/redeploy-server-when-idle.sh" ]]; then
      systemd-run --user --collect "$repo/deploy/redeploy-server-when-idle.sh" --no-build
      echo "Restart queued: Cowork restarts as soon as no task is running."
    else
      echo "WARNING: $repo/deploy/redeploy-server-when-idle.sh not found; set COWORK_REPO or restart Cowork yourself when idle."
    fi
  elif [[ $dry -eq 0 ]]; then
    echo "Restart Cowork when no task is running to load the new settings (or rerun with --restart)."
  fi
fi
