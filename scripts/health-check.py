"""Read-only production audit. Prints counts/statuses, never credentials or message bodies."""
import collections
import concurrent.futures
import datetime
import json
import pathlib
import shutil
import ssl
import subprocess
import sys
import urllib.error
import urllib.request

PROJECT = 'marketready-tours'
GCLOUD = shutil.which('gcloud') or '/opt/homebrew/share/google-cloud-sdk/bin/gcloud'
NOW = datetime.datetime.now(datetime.timezone.utc)
SINCE = (NOW - datetime.timedelta(days=8)).isoformat()
# Python.org macOS installations can lack their own CA bundle. Supplement
# default trust with macOS's installed roots; retain hostname/certificate checks.
TLS_CONTEXT = ssl.create_default_context()
if sys.platform == 'darwin' and pathlib.Path('/etc/ssl/cert.pem').is_file():
    TLS_CONTEXT.load_verify_locations(cafile='/etc/ssl/cert.pem')
try:
    TOKEN = '' if '--web-only' in sys.argv else subprocess.check_output([GCLOUD, 'auth', 'print-access-token'], text=True).strip()
except (OSError, subprocess.CalledProcessError):
    sys.exit('Google Cloud login needed. Run: ' + GCLOUD + ' auth login')


def api(url, body=None):
    request = urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(),
                                    headers={'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=45, context=TLS_CONTEXT) as response:
        return json.load(response)


def db(path, shallow=False):
    return api('https://' + PROJECT + '-default-rtdb.firebaseio.com/' + path + '.json' +
               ('?shallow=true' if shallow else ''))


def batch(paths):
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        return dict(zip(paths, pool.map(db, paths)))


def functions():
    data = api('https://cloudfunctions.googleapis.com/v2/projects/' + PROJECT + '/locations/-/functions')
    rows = data.get('functions', [])
    return {'count': len(rows), 'incomplete': bool(data.get('nextPageToken') or data.get('unreachable')),
            'states': dict(collections.Counter(row.get('state') for row in rows)),
            'writers': [{'name': row['name'].split('/')[-1],
                         'memory': row.get('serviceConfig', {}).get('availableMemory'),
                         'concurrency': row.get('serviceConfig', {}).get('maxInstanceRequestConcurrency')}
                        for row in rows if row['name'].split('/')[-1] in ['saveTour', 'deleteTour', 'markSponsorPaid']]}


def errors(page_size=1000, max_pages=50):
    # Cloud Logging can return an empty or partial page together with a nextPageToken while
    # it is still scanning. Reading one page reported "0 errors" on 2026-12-09 for a window
    # that held 21. Follow the token to the end, and fail loudly if the end is not reached.
    body = {
        'resourceNames': ['projects/' + PROJECT],
        'filter': 'timestamp >= "' + SINCE + '" AND (resource.type="cloud_run_revision" OR resource.type="cloud_function") AND (severity>=ERROR OR httpRequest.status>=500)',
        'pageSize': page_size, 'orderBy': 'timestamp desc'}
    rows = []
    for _ in range(max_pages):
        data = api('https://logging.googleapis.com/v2/entries:list', body)
        rows.extend(data.get('entries', []))
        if not data.get('nextPageToken'):
            break
        body['pageToken'] = data['nextPageToken']
    else:
        raise RuntimeError('error log query still incomplete after %d pages (%d entries read)' % (max_pages, len(rows)))
    return {'since': SINCE, 'count': len(rows), 'incomplete': False,
            'byService': dict(collections.Counter(row.get('resource', {}).get('labels', {}).get('service_name',
                row.get('resource', {}).get('labels', {}).get('function_name', 'unknown')) for row in rows)),
            'latestTimestamps': [row.get('timestamp') for row in rows[:10]]}


def tours():
    public = db('mrt_tours_public') or {}
    ids = db('mrt_tours_private', True) or {}
    fields = batch([f'mrt_tours_private/{i}/{f}' for i in ids for f in ['version', 'cancelled']])
    today = NOW.astimezone(datetime.timezone(datetime.timedelta(hours=-7))).date().isoformat()
    return {'publicCount': len(public), 'privateCount': len(ids),
            'versionMismatches': sum(not fields[f'mrt_tours_private/{i}/cancelled'] and
                (i not in public or fields[f'mrt_tours_private/{i}/version'] != public[i].get('version')) for i in ids),
            'publicWithoutPrivate': len(set(public) - set(ids)),
            'cancelledStillPublic': sum(bool(fields[f'mrt_tours_private/{i}/cancelled']) and i in public for i in ids),
            'upcoming': [{'name': t.get('name'), 'date': t.get('date'), 'listings': len(t.get('listings') or [])}
                         for t in public.values() if str(t.get('date', '')) >= today and not t.get('archived')]}


def statuses(node):
    ids = db(node, True) or {}
    fields = batch([f'{node}/{i}/status' for i in ids])
    return {'count': len(ids), 'statuses': dict(collections.Counter(v or 'pending' for v in fields.values()))}


def ratings():
    aggregates = db('mrt_ratings_public') or {}
    paths = [(t, l) for t in (db('mrt_ratings_private', True) or {})
             for l in (db('mrt_ratings_private/' + t, True) or {})]
    def count(pair):
        return len(db('mrt_ratings_private/' + pair[0] + '/' + pair[1], True) or {})
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        counts = list(pool.map(count, paths))
    return {'listingGroups': len(paths), 'evaluations': sum(counts),
            'countMismatches': sum(n != aggregates.get(t, {}).get(l, {}).get('count') for (t, l), n in zip(paths, counts))}


def scheduler():
    data = api('https://cloudscheduler.googleapis.com/v1/projects/' + PROJECT + '/locations/us-central1/jobs')
    return {'jobs': [{'name': j['name'].split('/')[-1], 'state': j.get('state'),
                      'lastStatus': j.get('status', {}).get('code', 0)} for j in data.get('jobs', [])],
            'incomplete': bool(data.get('nextPageToken'))}


def web():
    result = {}
    for path in ['/', '/app/']:
        try:
            # Cloudflare answers the default Python-urllib User-Agent with 403, which looked
            # like an outage. Identify the check honestly instead of imitating a browser.
            request = urllib.request.Request('https://marketreadytours.com' + path,
                                             headers={'User-Agent': 'mrt-health-check/1.0'})
            with urllib.request.urlopen(request, timeout=30, context=TLS_CONTEXT) as response:
                result[path] = {'http': response.status, 'server': response.headers.get('Server')}
        except urllib.error.HTTPError as error:
            result[path] = {'http': error.code, 'server': error.headers.get('Server'),
                            'cfMitigated': error.headers.get('cf-mitigated'),
                            'cfRay': error.headers.get('cf-ray')}
        except Exception as error:
            result[path] = {'checkFailed': str(error)}
    # Empty unauthenticated calls must reject before any production writes.
    for name in ['saveTour', 'submitIntake', 'submitRating', 'deleteTour']:
        request = urllib.request.Request('https://us-central1-' + PROJECT + '.cloudfunctions.net/' + name,
                                         data=b'{"data":{}}', headers={'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=30, context=TLS_CONTEXT) as response:
                result[name] = {'http': response.status, 'expectedAuthRejection': False}
        except urllib.error.HTTPError as error:
            result[name] = {'http': error.code, 'expectedAuthRejection':
                            error.code == 401 and 'UNAUTHENTICATED' in error.read().decode()}
        except Exception as error:
            result[name] = {'checkFailed': str(error)}
    return result


checks = [('functions', functions), ('errors', errors), ('tours', tours), ('ratings', ratings),
          ('scheduler', scheduler), ('web', web)]
for node in ['mrt_email_outbox', 'mrt_reminders', 'mrt_listing_requests', 'mrt_tour_requests', 'mrt_contact_requests']:
    checks.append((node, lambda n=node: statuses(n)))
checks.append(('ci', lambda: json.loads(subprocess.check_output([
    'gh', 'run', 'list', '--repo', 'braydondennis-ux/marketreadytours',
    '--workflow', 'Validate MarketReady Tours', '--limit', '3',
    '--json', 'createdAt,conclusion,headSha,status'], text=True))))
if '--web-only' in sys.argv:
    checks = [('web', web)]
result = {'checkedAt': NOW.isoformat()}
for name, check in checks:
    print('Checking ' + name + '...', file=sys.stderr, flush=True)
    try:
        result[name] = check()
    except Exception as error:
        result[name] = {'checkFailed': str(error)}
print(json.dumps(result, indent=2))
sys.exit(1 if any(isinstance(v, dict) and 'checkFailed' in v for v in result.values()) else 0)
