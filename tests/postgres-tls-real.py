"""CI-only ephemeral PKI/PostgreSQL fixture. No production credentials or data."""
import contextlib
import importlib.util
import io
import os
import pathlib
import subprocess
import tempfile
import time
import uuid
from unittest.mock import patch

root = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('rehearsal', root / 'scripts/rehearse-insight-postgres.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def run(args):
    result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if result.returncode:
        raise RuntimeError('Disposable TLS fixture setup failed; child output withheld')
    return result.stdout


def reject(source, category):
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            module.diagnose(image, source)
    except RuntimeError as error:
        if category not in str(error):
            raise AssertionError('Unexpected TLS rejection category') from None
    else:
        raise AssertionError('An untrusted certificate/hostname was accepted')


fixture = os.environ['POSTGRES_TEST_CONTAINER']
image = run(['docker', 'inspect', '--format', '{{.Image}}', fixture]).decode().strip()
name = 'insight-tls-ci-' + uuid.uuid4().hex[:12]
network = name + '-net'
hostname = 'insight-db-tls-fixture'
wrong_hostname = 'wrong-db-tls-fixture'
original_docker = module.docker


def fixture_docker(args, **kwargs):
    # Route source clients only to our isolated local fixture network.
    if args[0] == 'run' and '--network=none' not in args:
        args = [args[0], '--network', network, *args[1:]]
    return original_docker(args, **kwargs)


with tempfile.TemporaryDirectory(prefix='insight-tls-ci-') as temporary:
    certs = pathlib.Path(temporary)
    certs.chmod(0o755)
    run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
         '-keyout', str(certs / 'ca.key'), '-out', str(certs / 'ca.crt'),
         '-subj', '/CN=Disposable Insight CI CA', '-addext', 'basicConstraints=critical,CA:TRUE'])
    run(['openssl', 'req', '-new', '-newkey', 'rsa:2048', '-nodes',
         '-keyout', str(certs / 'server.key'), '-out', str(certs / 'server.csr'),
         '-subj', '/CN=' + hostname])
    (certs / 'server.ext').write_text('subjectAltName=DNS:' + hostname +
                                     '\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n')
    run(['openssl', 'x509', '-req', '-days', '2', '-in', str(certs / 'server.csr'),
         '-CA', str(certs / 'ca.crt'), '-CAkey', str(certs / 'ca.key'), '-CAcreateserial',
         '-out', str(certs / 'server.crt'), '-extfile', str(certs / 'server.ext')])
    run(['docker', 'network', 'create', '--internal', network])
    try:
        run(['docker', 'run', '-d', '--name', name, '--network', network,
             '--network-alias', hostname, '--network-alias', wrong_hostname,
             '--memory=512m', '--memory-swap=512m', '--cpus=1',
             '-e', 'POSTGRES_PASSWORD=ci-fixture-only',
             '-e', 'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256',
             '--mount', f'type=bind,src={certs},dst=/fixture',
             '--tmpfs', '/var/lib/postgresql/data:rw,uid=999,gid=999,mode=0700,size=128m',
             '--entrypoint', 'bash', image, '-euc',
             'chown 999:999 /fixture/server.key; chmod 600 /fixture/server.key; '
             'exec docker-entrypoint.sh postgres -c ssl=on '
             '-c ssl_cert_file=/fixture/server.crt -c ssl_key_file=/fixture/server.key '
             '-c shared_buffers=32MB'])
        for attempt in range(60):
            ready = subprocess.run(['docker', 'exec', name, 'pg_isready',
                                    '-h', '127.0.0.1', '-U', 'postgres'],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if ready.returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError('Disposable TLS fixture did not become ready')
        source = dict(PGHOST=hostname, PGPORT='5432', PGDATABASE='postgres', PGUSER='postgres',
                      PGPASSWORD='ci-fixture-only', PGSSLMODE='verify-full',
                      PGSSLROOTCERT=module.CLIENT_CA_BUNDLE, PGCHANNELBINDING='require',
                      PGCONNECT_TIMEOUT='10')
        # Valid supplied CA must work even if the client image has no CA package.
        with patch.object(module, 'docker', side_effect=fixture_docker), \
                patch.object(module, 'HOST_CA_BUNDLE', certs / 'ca.crt'):
            module.diagnose(image, source)
            reject(dict(source, PGHOST=wrong_hostname), 'tls_hostname_verification')
        # The normal host CA bundle must reject our ephemeral private CA.
        with patch.object(module, 'docker', side_effect=fixture_docker):
            reject(source, 'tls_certificate_verification')
        image_trust = run(['docker', 'run', '--rm', '--network=none', image, 'sh', '-c',
                          'if test -s /etc/ssl/certs/ca-certificates.crt; '
                          'then printf present; else printf absent; fi']).decode()
        print('Real TLS checks passed: trusted CA accepted; wrong CA and hostname rejected; '
              'client image system CA bundle=' + image_trust)
    finally:
        subprocess.run(['docker', 'rm', '-f', name], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL)
        subprocess.run(['docker', 'network', 'rm', network], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL)
