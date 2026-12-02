import importlib.util
import pathlib
import unittest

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
        self.assertEqual(env['PGSSLROOTCERT'], 'system')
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


if __name__ == '__main__':
    unittest.main()
