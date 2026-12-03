import contextlib
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

path = pathlib.Path(__file__).resolve().parents[1] / 'backup-insight-rehearsal.py'
spec = importlib.util.spec_from_file_location('backup', path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class BackupGuards(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.run = '20261202T145449Z'
        self.directory = self.root / self.run
        self.directory.mkdir(mode=0o700)
        (self.directory / 'insight.dump').write_bytes(b'PGDMP' + b'private fixture' * 5)
        checksum = module.digest(self.directory / 'insight.dump')
        (self.directory / 'SHA256SUMS').write_text(checksum + '  insight.dump\n')
        report = dict(restoreSucceeded=True, productionCutover=False,
                      backupSHA256=checksum, backupBytes=(self.directory / 'insight.dump').stat().st_size)
        (self.directory / 'report.json').write_text(json.dumps(report))
        for file in self.directory.iterdir():
            file.chmod(0o600)
        self.root_patch = patch.object(module, 'REHEARSALS', self.root)
        self.root_patch.start()
        self.addCleanup(self.root_patch.stop)

    def test_corruption_and_unrestored_dumps_rejected(self):
        directory, hashes = module.validate_archive(self.run)
        self.assertEqual(directory, self.directory)
        self.assertEqual(len(hashes), 3)
        (directory / 'insight.dump').write_bytes(b'PGDMPchanged private fixture')
        with self.assertRaisesRegex(RuntimeError, 'integrity failed'):
            module.validate_archive(self.run)
        (directory / 'report.json').write_text('{"restoreSucceeded": false}')
        with self.assertRaisesRegex(RuntimeError, 'no successful isolated restore'):
            module.validate_archive(self.run)

    def test_resource_shortage_refused_before_client_runs(self):
        with patch.object(module.shutil, 'disk_usage', return_value=Mock(free=2 * 1024 ** 3)), \
                patch.object(module.pathlib.Path, 'read_text', return_value='MemAvailable: 700000 kB\n'), \
                self.assertRaisesRegex(RuntimeError, '800 MiB'):
            module.capacity(self.directory)
        with patch.object(module.shutil, 'disk_usage', return_value=Mock(free=512 * 1024 ** 2)), \
                self.assertRaisesRegex(RuntimeError, '1 GiB'):
            module.capacity(self.directory)

    def test_paths_symlinks_and_public_permissions_rejected(self):
        for value in ['../../private', '/opt/private', '', self.run + '/..']:
            with self.assertRaisesRegex(RuntimeError, 'run ID'):
                module.validate_archive(value)
        (self.directory / 'report.json').chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, 'unsafe permissions'):
            module.validate_archive(self.run)
        (self.directory / 'report.json').unlink()
        (self.directory / 'report.json').symlink_to(self.directory / 'SHA256SUMS')
        with self.assertRaisesRegex(RuntimeError, 'unsafe permissions'):
            module.validate_archive(self.run)

    def test_error_output_never_exposes_secrets(self):
        result = subprocess.CompletedProcess([], 12, stdout=b'private output',
                                              stderr=b'private_key private_password')
        with patch.object(module.subprocess, 'run', return_value=result), \
                self.assertRaisesRegex(RuntimeError, 'wrong_password') as failure:
            module.command(['fixture'])
        self.assertNotIn('private', str(failure.exception).replace('private child output withheld', ''))

    def test_only_missing_repository_can_trigger_initialization(self):
        for setup in [False, True]:
            wrong = Mock(side_effect=RuntimeError('wrong_password'))
            with self.assertRaisesRegex(RuntimeError, 'wrong_password'):
                module.ensure_repository(wrong, setup)
            self.assertEqual(wrong.call_count, 1)
        missing = Mock(return_value=subprocess.CompletedProcess([], 10))
        with self.assertRaisesRegex(RuntimeError, 'Repository missing'):
            module.ensure_repository(missing, False)
        self.assertEqual(missing.call_count, 1)
        missing = Mock(side_effect=[subprocess.CompletedProcess([], 10), subprocess.CompletedProcess([], 0)])
        module.ensure_repository(missing, True)
        self.assertEqual(missing.call_args.args[0], ['init', '--repository-version=2'])

    def test_client_has_limits_readonly_mounts_tls_and_no_secret_arguments(self):
        config = dict(accessKey='private_access_key', secretKey='private_secret_key')
        with patch.object(module, 'command') as command:
            run = module.client(config, 'sha256:reviewed', self.directory)
            run(['check', '--read-data'])
        args = command.call_args.args[0]
        for expected in ['--memory=256m', '--memory-swap=256m', '--read-only',
                         '--cap-drop=ALL', '-e', 'RESTIC_CACERT=' + module.CONTAINER_CA]:
            self.assertIn(expected, args)
        self.assertIn('readonly', ' '.join(args))
        self.assertNotIn('--insecure-tls', args)
        self.assertNotIn('private_access_key', ' '.join(args))
        self.assertNotIn('private_secret_key', ' '.join(args))
        self.assertEqual(command.call_args.kwargs['env']['AWS_SECRET_ACCESS_KEY'], 'private_secret_key')
        self.assertFalse(any(x in args for x in ['-p', '--privileged', '/var/run/docker.sock']))

    def test_failed_or_corrupt_recovery_never_records_success(self):
        _, hashes = module.validate_archive(self.run)
        snapshot = 'a' * 64

        def fixture(args, **kwargs):
            if args[0] == 'backup':
                return subprocess.CompletedProcess([], 0, stdout=json.dumps({
                    'message_type': 'summary', 'snapshot_id': snapshot}).encode())
            if args[0] == 'dump':
                kwargs['stdout'].write(b'corrupt recovered bytes')
            return subprocess.CompletedProcess([], 0, stdout=b'')

        with contextlib.redirect_stdout(io.StringIO()), \
                self.assertRaisesRegex(RuntimeError, 'round-trip differs'):
            module.offsite_copy(fixture, self.directory, hashes)
        self.assertFalse((self.directory / 'offsite-proof.json').exists())


    def test_shared_storage_proof_and_scope(self):
        _, hashes = module.validate_archive(self.run)
        client = self.root / 'client.py'
        client.write_text('# fixture')
        client.chmod(0o600)
        config = self.root / 'storage.json'
        config.write_text(json.dumps(dict(tenant='insight', repository='postgres17')))
        config.chmod(0o600)
        proof = dict(snapshot='a' * 64, byteRoundTrip=True, fullRepositoryCheck=True,
                     sha256={str(self.directory / name): hashes[name] for name in module.FILES})
        response = subprocess.CompletedProcess([], 0, stdout=(json.dumps(proof) + '\nTRIGENYS_OFFSITE_BACKUP_VERIFIED\n').encode())
        with patch.object(module, 'STORAGE_CLIENT_SHA256', module.digest(client)), \
                patch.object(module, 'command', return_value=response) as runner:
            self.assertTrue(module.shared_storage_copy(client, config, self.directory, hashes)['encryptedOffsite'])
            self.assertIn('--full-check', runner.call_args.args[0])
            (self.directory / 'offsite-proof.json').unlink()
            response.stdout = (json.dumps({**proof, 'sha256': {}}) + '\nTRIGENYS_OFFSITE_BACKUP_VERIFIED\n').encode()
            with self.assertRaisesRegex(RuntimeError, 'proof mismatch'):
                module.shared_storage_copy(client, config, self.directory, hashes)
            self.assertFalse((self.directory / 'offsite-proof.json').exists())
            config.write_text(json.dumps(dict(tenant='virtual-learn', repository='authority')))
            with self.assertRaisesRegex(RuntimeError, 'Wrong shared'):
                module.shared_storage_copy(client, config, self.directory, hashes)

if __name__ == '__main__':
    unittest.main()
