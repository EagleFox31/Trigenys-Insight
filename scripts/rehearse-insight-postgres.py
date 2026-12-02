#!/usr/bin/env python3
"""Private dump + isolated restore on the VPS. Never switches the application."""
import argparse
import datetime
import fcntl
import hashlib
import json
import os
import pathlib
import re
import shutil
import ssl
import subprocess
import time
import urllib.parse

IMAGE = 'postgres:17-bookworm'
APP = 'insight'
ROOT = pathlib.Path('/opt/trigenys-insight/database-rehearsals')
HOST_CA_BUNDLE = pathlib.Path('/etc/ssl/certs/ca-certificates.crt')
CLIENT_CA_BUNDLE = '/run/insight-trust/ca-bundle.crt'


def client_trust_mount():
    """Use the host's installed public trust roots without changing the image."""
    try:
        bundle = HOST_CA_BUNDLE.resolve(strict=True)
        if not bundle.is_file() or not bundle.stat().st_size:
            raise ValueError()
        context = ssl.create_default_context(cafile=str(bundle))
        if context.cert_store_stats()['x509_ca'] < 1:
            raise ValueError()
    except (OSError, ValueError, ssl.SSLError):
        raise RuntimeError('Host CA bundle missing or invalid; TLS verification was not reduced') from None
    return ['--mount', f'type=bind,src={bundle},dst={CLIENT_CA_BUNDLE},readonly']


def source_environment(url):
    try:
        u = urllib.parse.urlsplit(url)
        if (u.scheme not in ('postgres', 'postgresql') or
                u.hostname != 'ep-patient-tooth-b1e8sauc.c-5.eu-central-1.aws.neon.tech' or
                u.path != '/trigenys_insight' or not u.username or not u.password):
            raise ValueError()
        return dict(PGHOST=u.hostname, PGPORT=str(u.port or 5432),
                    PGDATABASE='trigenys_insight', PGUSER=urllib.parse.unquote(u.username),
                    PGPASSWORD=urllib.parse.unquote(u.password), PGSSLMODE='verify-full',
                    # Minimal PostgreSQL images may purge their system CA package.
                    PGSSLROOTCERT=CLIENT_CA_BUNDLE,
                    PGCONNECT_TIMEOUT='20', PGCHANNELBINDING='require')
    except (ValueError, TypeError):
        raise RuntimeError('Expected the reviewed direct Insight Neon connection; refusing another source') from None


def capacity(available_mib, free_bytes):
    if available_mib < 1200 or free_bytes < 4 * 1024 ** 3:
        raise RuntimeError('Rehearsal needs 1200 MiB available RAM and 4 GiB free disk')


def safe_failure(stderr, returncode):
    """Classify locally; never return child messages or connection values."""
    message = (stderr or b'').decode('utf-8', errors='replace').lower()
    checks = [
        ('client_memory_limit', returncode == 137),
        ('server_version_mismatch', 'server version mismatch' in message),
        ('channel_binding_failed', 'channel binding' in message),
        ('tls_root_certificate', 'root certificate' in message),
        ('tls_certificate_verification', 'certificate verify failed' in message or
         'certificate verification failed' in message),
        ('tls_hostname_verification', 'does not match host name' in message),
        ('authentication_failed', 'password authentication failed' in message or
         'no password supplied' in message),
        ('server_access_rejected', 'no pg_hba.conf entry' in message),
        ('database_permissions', 'permission denied' in message or 'must be owner' in message),
        ('dns_resolution_failed', 'could not translate host name' in message or
         'name or service not known' in message),
        ('network_timeout', 'timeout expired' in message or 'connection timed out' in message),
        ('connection_refused', 'connection refused' in message),
        ('connection_limit', 'too many connections' in message or
         'remaining connection slots' in message),
        ('neon_endpoint_unavailable', 'quota' in message or 'endpoint is disabled' in message),
        ('docker_run_failed', returncode == 125),
    ]
    return dict(category=next((name for name, matched in checks if matched),
                              'postgresql_or_docker_error_unclassified'), exitCode=returncode)


def docker(args, *, env=None, stdin=None, stdout=None, timeout=180):
    # Never inherit child output: SQL errors can include private row contents.
    result = subprocess.run(['docker', *args], input=stdin, stdout=stdout or subprocess.PIPE,
                            stderr=subprocess.PIPE, env=env, timeout=timeout, check=False)
    if result.returncode:
        raise RuntimeError('Docker/PostgreSQL step failed: ' +
                           json.dumps(safe_failure(result.stderr, result.returncode)))
    return result.stdout or b''


def diagnose(image_id, source):
    """Use an existing image and read-only clients; create no dump or database."""
    limits = ['--rm', '--memory=256m', '--memory-swap=256m', '--cpus=1']
    version = docker(['run', *limits, '--network=none', image_id, 'pg_dump', '--version'])
    match = re.search(rb'PostgreSQL\) (\d+(?:\.\d+){1,2})', version)
    if not match:
        raise RuntimeError('Could not read the PostgreSQL client version safely')
    trust_mount = client_trust_mount()
    source = dict(source, PGOPTIONS='-c default_transaction_read_only=on')
    environment = dict(os.environ, **source)
    pg_env = [arg for name in source for arg in ('-e', name)]
    connection = json.loads(docker([
        'run', *limits, *trust_mount, *pg_env, image_id, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c',
        "SELECT json_build_object('serverVersionNum', current_setting('server_version_num')::int,"
        " 'readOnly', current_setting('default_transaction_read_only'));"], env=environment))
    # Only the integer version and fixed read-only flag may leave this process.
    report = dict(clientVersion=match.group(1).decode('ascii'),
                  serverVersionNum=int(connection['serverVersionNum']),
                  readOnly=connection['readOnly'] == 'on', connectionSucceeded=True)
    if not report['readOnly']:
        raise RuntimeError('Diagnostic connection was not read-only')
    print(json.dumps(report), flush=True)
    docker(['run', *limits, *trust_mount, *pg_env, image_id, 'pg_dump', '-Fc', '--schema-only',
            '--no-owner', '--no-acl'], env=environment, stdout=subprocess.DEVNULL)
    print(json.dumps(dict(schemaDumpSucceeded=True, applicationChanged=False,
                          productionCutover=False)), flush=True)


def available_memory():
    for line in pathlib.Path('/proc/meminfo').read_text().splitlines():
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) // 1024
    raise RuntimeError('Cannot determine available memory')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--rehearse', action='store_true', help='Create a private dump and isolated disposable restore')
    mode.add_argument('--diagnose', action='store_true', help='Read-only connection/schema checks; no dump or restore')
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise RuntimeError('Run on the VPS using sudo; do not copy secrets into this command')
    os.umask(0o077)
    with open('/run/lock/trigenys-insight-db-rehearsal.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        original = json.loads(docker(['inspect', APP]))[0]
        values = dict(item.split('=', 1) for item in original['Config']['Env'] if '=' in item)
        source = source_environment(values.get('DATABASE_URL_UNPOOLED'))
        free = shutil.disk_usage('/opt/trigenys-insight').free
        memory = available_memory()
        capacity(memory, free)
        plan = dict(mode='diagnostic' if args.diagnose else 'rehearsal' if args.rehearse else 'plan',
                    source='trigenys_insight / reviewed Neon production endpoint',
                    availableMiB=memory, freeDiskGiB=round(free / 1024 ** 3, 1),
                    targetMemoryMiB=512, clientMemoryMiB=256, publishedPorts=0,
                    applicationChanged=False)
        print(json.dumps(plan), flush=True)
        if args.diagnose:
            # The earlier attempt already pulled this image. Do not download again.
            image = json.loads(docker(['image', 'inspect', IMAGE]))[0]
            diagnose(image['Id'], source)
            return
        if not args.rehearse:
            return
        # Immutable local image ID is used after the official tag was resolved.
        docker(['pull', IMAGE], timeout=300)
        image = json.loads(docker(['image', 'inspect', IMAGE]))[0]
        image_id = image['Id']
        # Pulling the image can take time; do not rely on the earlier capacity snapshot.
        capacity(available_memory(), shutil.disk_usage('/opt/trigenys-insight').free)
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        directory = ROOT / stamp
        ROOT.mkdir(mode=0o700, exist_ok=True)
        ROOT.chmod(0o700)
        directory.mkdir(mode=0o700)  # An existing run is never overwritten.
        backup = directory / 'insight.dump'
        trust_mount = client_trust_mount()
        environment = dict(os.environ, **source)
        pg_env = [arg for name in source for arg in ('-e', name)]
        print('Creating private consistent dump; application stays online.', flush=True)
        with backup.open('xb') as file:
            docker(['run', '--rm', '--memory=256m', '--memory-swap=256m', '--cpus=1',
                    *trust_mount, *pg_env, image_id, 'pg_dump', '-Fc', '--no-owner', '--no-acl'],
                   env=environment, stdout=file, timeout=300)
        checksum = hashlib.sha256(backup.read_bytes()).hexdigest()
        (directory / 'SHA256SUMS').write_text(checksum + '  insight.dump\n')
        candidate = 'insight-db-rehearsal-' + stamp.lower()
        volume = candidate + '-data'
        secret_env = dict(os.environ, POSTGRES_PASSWORD=os.urandom(32).hex())
        # Separate namespace, no network and no published port. This database
        # cannot be mistaken for a production service or reached by the app.
        docker(['volume', 'create', '--label', 'trigenys.purpose=insight-db-rehearsal', volume])
        docker(['run', '-d', '--name', candidate, '--network=none', '--restart=no',
                '--memory=512m', '--memory-swap=512m', '--cpus=1', '--pids-limit=128',
                '--label', 'trigenys.purpose=insight-db-rehearsal',
                '-e', 'POSTGRES_PASSWORD', '-v', volume + ':/var/lib/postgresql/data',
                image_id, '-c', 'shared_buffers=64MB', '-c', 'work_mem=2MB',
                '-c', 'maintenance_work_mem=64MB', '-c', 'max_connections=20'], env=secret_env)
        try:
            for attempt in range(90):
                try:
                    docker(['exec', candidate, 'pg_isready', '-U', 'postgres'], timeout=5)
                    break
                except RuntimeError:
                    if attempt == 89:
                        raise RuntimeError('Rehearsal database did not become ready') from None
                    time.sleep(1)
            print('Restoring the private dump into the isolated database.', flush=True)
            with backup.open('rb') as file:
                result = subprocess.run(['docker', 'exec', '-i', candidate, 'pg_restore',
                                         '-U', 'postgres', '-d', 'postgres', '--no-owner', '--no-acl',
                                         '--single-transaction', '--exit-on-error'],
                                        stdin=file, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        timeout=300, check=False)
            if result.returncode:
                raise RuntimeError('Restore failed; private SQL output withheld')
            summary = json.loads(docker(['exec', candidate, 'psql', '-U', 'postgres', '-d', 'postgres',
                                         '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', """
                SELECT json_build_object(
                  'posts',(SELECT count(*) FROM posts),
                  'localized_rows',(SELECT count(*) FROM posts_locales),
                  'exports',(SELECT count(*) FROM insight_social_exports),
                  'jobs',(SELECT count(*) FROM payload_jobs),
                  'sources',(SELECT count(*) FROM research_sources),
                  'media',(SELECT count(*) FROM media));"""]))
            report = dict(plan, restoreSucceeded=True, backupBytes=backup.stat().st_size,
                          backupSHA256=checksum, postgresImageId=image_id,
                          postgresRepoDigests=image.get('RepoDigests', []),
                          sourceAppImageId=original['Image'], restoredCounts=summary,
                          candidateContainer=candidate, candidateVolume=volume,
                          productionCutover=False, fullSnapshotComparison=False,
                          note='Source remained writable. Final fingerprint/sequence comparison requires quiescence.')
            (directory / 'report.json').write_text(json.dumps(report, indent=2) + '\n')
            print(json.dumps(report), flush=True)
        finally:
            # Keep the private backup/volume for review; never delete user data.
            docker(['stop', candidate], timeout=40)
        print('Rehearsal finished; application and Neon source unchanged. Candidate stopped.', flush=True)


if __name__ == '__main__':
    try:
        main()
    except RuntimeError as error:
        # Only our fixed, redacted messages use RuntimeError.
        print('Rehearsal failed: ' + str(error) + '. Application was not switched.', flush=True)
        raise SystemExit(1)
    except Exception:
        # No tracebacks or child stderr: both can contain secrets/private SQL.
        print('Rehearsal failed; application was not switched. Private state retained for review.', flush=True)
        raise SystemExit(1)
