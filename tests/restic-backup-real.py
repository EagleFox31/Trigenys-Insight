"""Actual encrypted backup/check/download on disposable local fixtures, no cloud keys."""
import importlib.util
import json
import os
import pathlib
import subprocess
import tempfile
from unittest.mock import patch

script = pathlib.Path(__file__).resolve().parents[1] / 'scripts/backup-insight-rehearsal.py'
spec = importlib.util.spec_from_file_location('backup', script)
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)

backup.command(['docker', 'pull', backup.IMAGE])
image = json.loads(backup.command(['docker', 'image', 'inspect', backup.IMAGE]).stdout)[0]['Id']
with tempfile.TemporaryDirectory(prefix='insight-backup-fixture-') as temporary:
    root = pathlib.Path(temporary)
    repository = root / 'repository'
    repository.mkdir()
    state = root / 'state'
    state.mkdir(mode=0o700)
    password = state / 'restic-password'
    password.write_text('disposable-recovery-password-fixture-only\n')
    password.chmod(0o600)
    archives = root / 'archives'
    archives.mkdir(mode=0o700)
    directory = archives / '20261202T145449Z'
    directory.mkdir(mode=0o700)
    (directory / 'insight.dump').write_bytes(b'PGDMP' + os.urandom(65536))
    checksum = backup.digest(directory / 'insight.dump')
    (directory / 'SHA256SUMS').write_text(checksum + '  insight.dump\n')
    (directory / 'report.json').write_text(json.dumps(dict(
        restoreSucceeded=True, productionCutover=False, backupSHA256=checksum,
        backupBytes=(directory / 'insight.dump').stat().st_size)))
    for file in directory.iterdir():
        file.chmod(0o600)
    real_command = backup.command

    def local_only(args, **kwargs):
        # Keep the production client builder, but replace cloud storage by a
        # writable fixture mount and physically disable this client's network.
        assert args[:3] == ['docker', 'run', '--rm']
        args = [*args[:3], '--network=none', '--mount',
                f'type=bind,src={repository},dst=/repository', *args[3:]]
        return real_command(args, **kwargs)

    with patch.object(backup, 'STATE', state), patch.object(backup, 'REHEARSALS', archives), \
            patch.object(backup, 'REPOSITORY', '/repository'), \
            patch.object(backup, 'command', local_only):
        run = backup.client(dict(accessKey='unused-fixture', secretKey='unused-fixture'), image, directory)
        backup.ensure_repository(run, setup=True)
        _, hashes = backup.validate_archive(directory.name)
        proof = backup.offsite_copy(run, directory, hashes)
        assert proof['byteRoundTrip'] and proof['readDataCheck']
        assert proof['hashes']['insight.dump'] == checksum
        assert proof['applicationChanged'] is False and proof['dailyBackupConfigured'] is False
        # A wrong password must never cause reinitialization or a false success.
        password.write_text('another-incorrect-fixture-password\n')
        try:
            backup.ensure_repository(run, setup=True)
            raise AssertionError('Wrong password accepted')
        except RuntimeError as error:
            assert 'wrong_password' in str(error)
        password.write_text('disposable-recovery-password-fixture-only\n')
        run(['check', '--read-data'])
    print('Real Restic fixture passed: encrypted backup, full check, byte-identical recovery; wrong password rejected.')
