#!/usr/bin/env python3
"""Encrypt an already restored rehearsal archive off-site; never connects to a DB."""
import argparse
import datetime
import fcntl
import getpass
import hashlib
import json
import os
import pathlib
import re
import shutil
import ssl
import stat
import subprocess
import sys
import tempfile

REHEARSALS = pathlib.Path('/opt/trigenys-insight/database-rehearsals')
STATE = pathlib.Path('/opt/trigenys-insight/database-backups')
BUCKET = 'trigenys-insight-backups-private'
REPOSITORY = ('s3:https://28007ba3301ed34cfeb04c2a19b68e9f.r2.cloudflarestorage.com/'
              + BUCKET + '/postgres17')
IMAGE = 'restic/restic:0.20.0'
FILES = ('insight.dump', 'report.json', 'SHA256SUMS')
CA = pathlib.Path('/etc/ssl/certs/ca-certificates.crt')
CONTAINER_CA = '/run/insight-trust/ca-bundle.crt'


def private_path(path, *, directory=False):
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise RuntimeError('Expected an owner-only regular file or directory; refusing unsafe permissions')
    return path


def digest(path):
    with path.open('rb') as stream:
        return stream_digest(stream)


def stream_digest(stream):
    # Ubuntu 22.04 ships Python 3.10, before hashlib.file_digest was added.
    checksum = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        checksum.update(chunk)
    return checksum.hexdigest()


def capacity(directory):
    if shutil.disk_usage(directory).free < 1024 ** 3:
        raise RuntimeError('Off-site verification needs 1 GiB free disk')
    memory = next(int(line.split()[1]) // 1024 for line in
                  pathlib.Path('/proc/meminfo').read_text().splitlines()
                  if line.startswith('MemAvailable:'))
    if memory < 800:
        raise RuntimeError('Off-site verification needs 800 MiB available RAM')


def validate_archive(run):
    if not re.fullmatch(r'\d{8}T\d{6}Z', run):
        raise RuntimeError('Expected a rehearsal run ID, not a path')
    private_path(REHEARSALS, directory=True)
    directory = private_path(REHEARSALS / run, directory=True)
    for name in FILES:
        private_path(directory / name)
    report = json.loads((directory / 'report.json').read_text())
    if report.get('restoreSucceeded') is not True or report.get('productionCutover') is not False:
        raise RuntimeError('This archive has no successful isolated restore report')
    backup = directory / 'insight.dump'
    checksum = digest(backup)
    with backup.open('rb') as stream:
        magic = stream.read(5)
    if (magic != b'PGDMP' or report.get('backupBytes') != backup.stat().st_size
            or report.get('backupSHA256') != checksum
            or (directory / 'SHA256SUMS').read_text() != checksum + '  insight.dump\n'):
        raise RuntimeError('Rehearsal archive integrity failed; nothing uploaded')
    return directory, {name: digest(directory / name) for name in FILES}


def atomic_private_json(path, value):
    fd, temporary = tempfile.mkstemp(prefix='.backup-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(value, stream, indent=2)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def configure():
    config_path = STATE / 'config.json'
    password_path = STATE / 'restic-password'
    if config_path.exists() or password_path.exists():
        raise RuntimeError('Existing backup configuration preserved; refusing to replace recovery credentials')
    if not sys.stdin.isatty():
        raise RuntimeError('Configure interactively in the existing SSH terminal; never send secrets in chat')
    print('R2 credentials must have Object Read & Write for ' + BUCKET + ' only.', flush=True)
    access = getpass.getpass('R2 Access Key ID (hidden): ')
    secret = getpass.getpass('R2 Secret Access Key (hidden): ')
    password = getpass.getpass('New backup password, saved separately outside this VPS (20+ characters): ')
    confirm = getpass.getpass('Confirm backup password: ')
    if (not re.fullmatch(r'[A-Za-z0-9/+_=.-]{16,256}', access)
            or not re.fullmatch(r'[A-Za-z0-9/+_=.-]{32,256}', secret)
            or len(password) < 20 or '\n' in password or '\r' in password or password != confirm):
        raise RuntimeError('Invalid or mismatched credentials; configuration not saved')
    if input('Recovery password saved outside this VPS? Type YES: ').strip() != 'YES':
        raise RuntimeError('Save the recovery password separately before continuing')
    # umask is set by main before creating either private file.
    with password_path.open('x') as stream:
        stream.write(password + '\n')
        stream.flush()
        os.fsync(stream.fileno())
    config = dict(version=1, bucket=BUCKET, repository=REPOSITORY,
                  accessKey=access, secretKey=secret)
    atomic_private_json(config_path, config)
    return config


def load_config():
    private_path(STATE / 'config.json')
    private_path(STATE / 'restic-password')
    config = json.loads((STATE / 'config.json').read_text())
    if (config.get('version') != 1 or config.get('bucket') != BUCKET
            or config.get('repository') != REPOSITORY
            or not re.fullmatch(r'[A-Za-z0-9/+_=.-]{16,256}', config.get('accessKey', ''))
            or not re.fullmatch(r'[A-Za-z0-9/+_=.-]{32,256}', config.get('secretKey', ''))):
        raise RuntimeError('Backup configuration does not match the dedicated private repository')
    return config


def command(args, *, env=None, stdout=None, accepted=(0,), timeout=600):
    result = subprocess.run(args, env=env, stdout=stdout if stdout is not None else subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=timeout, check=False)
    if result.returncode not in accepted:
        categories = {10: 'repository_missing', 11: 'repository_locked', 12: 'wrong_password',
                      125: 'docker_failed', 137: 'memory_limit'}
        category = categories.get(result.returncode, 'backup_command_failed')
        raise RuntimeError(f'{category} (exit {result.returncode}); private child output withheld')
    return result


def pinned_image(config, setup):
    image = config.get('resticImageId')
    if image:
        if not re.fullmatch(r'sha256:[0-9a-f]{64}', image):
            raise RuntimeError('Invalid pinned backup image')
        command(['docker', 'image', 'inspect', image])
        return image
    if not setup:
        raise RuntimeError('Backup setup has not pinned its client image yet')
    print('Downloading the official backup client on the VPS only.', flush=True)
    command(['docker', 'pull', IMAGE])
    info = json.loads(command(['docker', 'image', 'inspect', IMAGE]).stdout)[0]
    image = info['Id']
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', image):
        raise RuntimeError('Could not pin the backup client image')
    config.update(resticImageId=image, resticRepoDigests=info.get('RepoDigests', []))
    atomic_private_json(STATE / 'config.json', config)
    return image


def client(config, image, directory):
    bundle = CA.resolve(strict=True)
    if ssl.create_default_context(cafile=str(bundle)).cert_store_stats()['x509_ca'] < 1:
        raise RuntimeError('Host CA bundle invalid; TLS verification was not reduced')
    environment = dict(os.environ, AWS_ACCESS_KEY_ID=config['accessKey'],
                       AWS_SECRET_ACCESS_KEY=config['secretKey'])
    args = ['docker', 'run', '--rm', '--memory=256m', '--memory-swap=256m', '--cpus=1',
            '--pids-limit=128', '--read-only', '--cap-drop=ALL',
            '--security-opt=no-new-privileges:true', '--tmpfs', '/tmp:size=64m',
            '--mount', f'type=bind,src={directory},dst=/data,readonly',
            '--mount', f'type=bind,src={STATE / "restic-password"},dst=/run/backup-password,readonly',
            '--mount', f'type=bind,src={bundle},dst={CONTAINER_CA},readonly',
            '-e', 'AWS_ACCESS_KEY_ID', '-e', 'AWS_SECRET_ACCESS_KEY',
            '-e', 'AWS_DEFAULT_REGION=auto', '-e', 'AWS_EC2_METADATA_DISABLED=true',
            '-e', f'RESTIC_REPOSITORY={REPOSITORY}',
            '-e', 'RESTIC_PASSWORD_FILE=/run/backup-password',
            '-e', f'RESTIC_CACERT={CONTAINER_CA}', '-e', 'GOMAXPROCS=1',
            image, '--no-cache', '-o', 's3.connections=2', '-o', 's3.bucket-lookup=path']

    def run(arguments, **kwargs):
        return command([*args, *arguments], env=environment, **kwargs)
    return run


def ensure_repository(run, setup):
    status = run(['cat', 'config'], accepted=(0, 10))
    if status.returncode == 10:
        if not setup:
            raise RuntimeError('Repository missing; setup is required before the first backup')
        run(['init', '--repository-version=2'])
    # Any authentication/TLS/unknown failure is fatal, never a reason to reinitialize.


def offsite_copy(run, directory, hashes):
    print('Encrypting the existing archive into the private off-site repository.', flush=True)
    output = run(['backup', '--json', '--host', 'trigenys-insight-vps',
                  '--tag', 'migration-baseline', *('/data/' + name for name in FILES)]).stdout
    summaries = [json.loads(line) for line in output.splitlines() if line.strip()]
    summaries = [item for item in summaries if item.get('message_type') == 'summary']
    snapshot = summaries[-1].get('snapshot_id', '') if summaries else ''
    if not re.fullmatch(r'[0-9a-f]{8,64}', snapshot):
        raise RuntimeError('Backup did not confirm a snapshot; no recovery proof recorded')
    print('Checking repository integrity and downloading the encrypted copy for byte verification.', flush=True)
    run(['check', '--read-data'])
    for name in FILES:
        # No restored plaintext is exposed to logs or left as an extra persistent copy.
        with tempfile.TemporaryFile(dir=directory) as recovered:
            run(['dump', snapshot, '/data/' + name], stdout=recovered)
            recovered.seek(0)
            if stream_digest(recovered) != hashes[name]:
                raise RuntimeError('Off-site round-trip differs; no recovery proof recorded')
    proof = dict(verifiedAt=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                 repository=REPOSITORY, snapshot=snapshot, hashes=hashes,
                 readDataCheck=True, byteRoundTrip=True, encryptedOffsite=True,
                 productionCutover=False, applicationChanged=False,
                 dailyBackupConfigured=False)
    atomic_private_json(directory / 'offsite-proof.json', proof)
    return proof


# Exact shared client from Trigenys/trigenys-storage@8e7c397878b1921283ddb19d00fbb3d6f41bed7b.
STORAGE_CLIENT_SHA256 = '03e2b05db7b267a5b0e6954629bd8a4ad02daefeb811ae7d7f0b9b2d343b424d'


def shared_storage_copy(client, config, directory, hashes):
    private_path(config)
    info = client.lstat()
    if (not client.is_absolute() or client.resolve() != client or not stat.S_ISREG(info.st_mode)
            or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022
            or digest(client) != STORAGE_CLIENT_SHA256):
        raise RuntimeError('Reviewed shared Storage client required')
    cfg = json.loads(config.read_text())
    if (cfg.get('tenant'), cfg.get('repository')) != ('insight', 'postgres17'):
        raise RuntimeError('Wrong shared Storage repository')
    output = command([sys.executable, str(client), '--config', str(config), '--backup',
                      *(str(directory / name) for name in FILES),
                      '--tag', 'insight-migration-baseline', '--full-check'], timeout=1200).stdout.decode().splitlines()
    if len(output) != 2 or output[1] != 'TRIGENYS_OFFSITE_BACKUP_VERIFIED':
        raise RuntimeError('Shared client did not verify the backup')
    result = json.loads(output[0])
    if (result.get('byteRoundTrip') is not True or result.get('fullRepositoryCheck') is not True
            or result.get('sha256') != {str(directory / name): hashes[name] for name in FILES}
            or not re.fullmatch(r'[0-9a-f]{8,64}', result.get('snapshot', ''))):
        raise RuntimeError('Shared Storage proof mismatch; no success recorded')
    proof = dict(verifiedAt=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                 repository='storage:insight/postgres17', snapshot=result['snapshot'], hashes=hashes,
                 readDataCheck=True, byteRoundTrip=True, encryptedOffsite=True,
                 productionCutover=False, applicationChanged=False, dailyBackupConfigured=False)
    atomic_private_json(directory / 'offsite-proof.json', proof)
    return proof


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    choice = parser.add_mutually_exclusive_group(required=True)
    choice.add_argument('--plan', metavar='RUN')
    choice.add_argument('--backup', metavar='RUN')
    parser.add_argument('--setup', action='store_true', help='First-time interactive R2 configuration')
    parser.add_argument('--storage-client', type=pathlib.Path, help='Reviewed shared Storage client')
    parser.add_argument('--storage-config', type=pathlib.Path, help='Private repository configuration')
    args = parser.parse_args()
    shared = bool(args.storage_client and args.storage_config)
    if bool(args.storage_client) != bool(args.storage_config) or (shared and args.setup):
        raise RuntimeError('Supply both shared Storage options; initialize shared repository separately')
    if os.geteuid() != 0:
        raise RuntimeError('Run with sudo in the existing VPS SSH terminal')
    os.umask(0o077)
    directory, hashes = validate_archive(args.plan or args.backup)
    plan = dict(mode='offsite-backup' if args.backup else 'plan',
                transport='shared-storage-restic' if shared else 'legacy-s3-restic',
                bucket=None if shared else BUCKET,
                backupBytes=(directory / 'insight.dump').stat().st_size,
                backupSHA256=hashes['insight.dump'], clientMemoryMiB=256,
                applicationChanged=False, productionCutover=False, databaseRead=False)
    print(json.dumps(plan), flush=True)
    if not args.backup:
        return
    capacity(directory)
    STATE.mkdir(mode=0o700, exist_ok=True)
    private_path(STATE, directory=True)
    with (STATE / '.lock').open('a') as lock:
        private_path(STATE / '.lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if shared:
            # No legacy R2 credentials, Docker pull or S3-specific setup.
            _, fresh_hashes = validate_archive(args.backup)
            if fresh_hashes != hashes:
                raise RuntimeError('Archive changed; refusing this backup')
            proof = shared_storage_copy(args.storage_client, args.storage_config, directory, hashes)
            print(json.dumps(proof), flush=True)
            print('Shared off-site backup verified. Application and Neon unchanged.', flush=True)
            return
        config = (configure() if args.setup and not (STATE / 'config.json').exists()
                  else load_config())
        image = pinned_image(config, args.setup)
        capacity(directory)  # Recheck after interactive setup and image download.
        run = client(config, image, directory)
        ensure_repository(run, args.setup)
        # Validate again after interactive setup/download; never upload a replaced archive.
        _, fresh_hashes = validate_archive(args.backup)
        if fresh_hashes != hashes:
            raise RuntimeError('Archive changed during setup; refusing this backup')
        proof = offsite_copy(run, directory, hashes)
        print(json.dumps(proof), flush=True)
        print('Off-site backup verified. Application and Neon unchanged; daily backup not configured.', flush=True)


if __name__ == '__main__':
    try:
        main()
    except RuntimeError as error:
        print('Backup stopped: ' + str(error), flush=True)
        raise SystemExit(1)
    except Exception:
        print('Backup stopped; private output withheld. Application and Neon unchanged.', flush=True)
        raise SystemExit(1)
