import importlib.util
import contextlib
import io
import json
import pathlib
import unittest
from unittest.mock import patch

path = pathlib.Path(__file__).resolve().parents[1] / 'rehearse-insight-postgres.py'
spec = importlib.util.spec_from_file_location('rehearsal', path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RehearsalGuards(unittest.TestCase):
    def test_direct_known_source_only(self):
        url = 'postgresql://app:private%40value@ep-patient-tooth-b1e8sauc.c-5.eu-central-1.aws.neon.tech/trigenys_insight'
        env = module.source_environment(url)
        self.assertEqual(env['PGPASSWORD'], 'private@value')
        self.assertEqual(env['PGSSLMODE'], 'verify-full')
        self.assertEqual(env['PGSSLROOTCERT'], module.CLIENT_CA_BUNDLE)
        for invalid in [None, url.replace('trigenys_insight', 'other_product'),
                        url.replace('ep-patient-tooth-b1e8sauc.', 'ep-patient-tooth-b1e8sauc-pooler.'),
                        url.replace('postgresql:', 'https:')]:
            with self.assertRaises(RuntimeError) as error:
                module.source_environment(invalid)
            self.assertNotIn('private', str(error.exception))

    def test_refuses_resource_shortage(self):
        module.capacity(1860, 12 * 1024 ** 3)
        with self.assertRaises(RuntimeError):
            module.capacity(1199, 12 * 1024 ** 3)
        with self.assertRaises(RuntimeError):
            module.capacity(1860, 3 * 1024 ** 3)

    def test_failure_categories_never_expose_child_output(self):
        private = 'postgresql://private_user:private_password@private_host/private_database'
        cases = [
            ('channel binding required', 'channel_binding_failed', 1),
            ('root certificate file does not exist', 'tls_root_certificate', 1),
            ('SSL error: certificate verify failed', 'tls_certificate_verification', 1),
            ('password authentication failed', 'authentication_failed', 1),
            ('aborting because of server version mismatch', 'server_version_mismatch', 1),
            ('permission denied for table private_table', 'database_permissions', 1),
            ('timeout expired', 'network_timeout', 1),
            ('arbitrary SQL value: private_row', 'postgresql_or_docker_error_unclassified', 1),
            ('private memory details', 'client_memory_limit', 137),
        ]
        for message, category, code in cases:
            result = module.safe_failure((message + ' ' + private).encode(), code)
            self.assertEqual(result, {'category': category, 'exitCode': code})
            self.assertNotIn('private', json.dumps(result))

    def test_diagnostic_only_runs_bounded_read_only_clients(self):
        responses = [b'pg_dump (PostgreSQL) 17.12 (Debian)\n',
                     b'{"serverVersionNum":170012,"readOnly":"on"}', b'']
        with patch.object(module, 'docker', side_effect=responses) as mocked, \
                patch.object(module, 'client_trust_mount', return_value=[
                    '--mount', 'type=bind,src=/trusted/roots.crt,dst=/run/insight-trust/ca-bundle.crt,readonly']), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            module.diagnose('sha256:reviewed_image', {'PGPASSWORD': 'private_password'})
        calls = mocked.call_args_list
        self.assertEqual(len(calls), 3)
        for call in calls:
            args = call.args[0]
            self.assertEqual(args[0], 'run')
            self.assertIn('--memory=256m', args)
            self.assertIn('--memory-swap=256m', args)
            self.assertNotIn('-d', args)
            self.assertNotIn('-p', args)
            self.assertNotIn('private_password', ' '.join(args))
        self.assertIn('--schema-only', calls[2].args[0])
        self.assertEqual(calls[2].kwargs['stdout'], module.subprocess.DEVNULL)
        self.assertEqual(calls[1].kwargs['env']['PGOPTIONS'],
                         '-c default_transaction_read_only=on')
        self.assertNotIn('private_password', output.getvalue())
        for call in calls[1:]:
            self.assertIn('type=bind,src=/trusted/roots.crt,dst=/run/insight-trust/ca-bundle.crt,readonly',
                          call.args[0])

    def test_missing_ca_bundle_fails_closed(self):
        with patch.object(module, 'HOST_CA_BUNDLE', pathlib.Path('/missing-insight-fixture-ca.crt')), \
                self.assertRaisesRegex(RuntimeError, 'TLS verification was not reduced'):
            module.client_trust_mount()

    def test_docker_error_prints_category_only(self):
        failed = module.subprocess.CompletedProcess([], 1, stdout=b'',
                    stderr=b'password authentication failed for private_user with private_password')
        with patch.object(module.subprocess, 'run', return_value=failed), \
                self.assertRaises(RuntimeError) as error:
            module.docker(['run', 'reviewed_image', 'pg_dump'])
        self.assertIn('authentication_failed', str(error.exception))
        self.assertNotIn('private', str(error.exception))


if __name__ == '__main__':
    unittest.main()
