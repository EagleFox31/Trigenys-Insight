import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
spec = importlib.util.spec_from_file_location("insight_backup", Path(__file__).parents[1] / "backup-insight-postgres.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class BackupContractTest(unittest.TestCase):
    def test_receipt_requires_verified_readback_and_exact_bytes(self):
        with tempfile.TemporaryDirectory() as d:
            archive = Path(d) / "fixture.dump"
            archive.write_bytes(b"PGDMP synthetic")
            proof = {"snapshot": "a" * 64, "sha256": {str(archive): module.digest(archive)},
                     "byteRoundTrip": True, "fullRepositoryCheck": True}
            def receipt(p):
                return (json.dumps(p) + "\nTRIGENYS_OFFSITE_BACKUP_VERIFIED\n").encode()
            self.assertFalse(module.verify_receipt(receipt(proof), archive)["databaseRestoreVerified"])
            for changed in ({"fullRepositoryCheck": False}, {"byteRoundTrip": False}, {"sha256": {}}, {"snapshot": "bad"}):
                with self.assertRaises(ValueError):
                    module.verify_receipt(receipt({**proof, **changed}), archive)
            archive.write_bytes(b"changed")
            with self.assertRaises(ValueError):
                module.verify_receipt(receipt(proof), archive)

    def test_shared_scope_is_exact_and_checked_before_dump(self):
        self.assertEqual(module.SCOPE, ("insight", "postgres17"))
        with patch.object(module, "qualify_client", side_effect=ValueError("not qualified")), patch.object(module, "dump_archive") as dump:
            with self.assertRaises(ValueError):
                module.backup({"storageClient": Path("/no-client"), "storageConfig": Path("/no-config")})
            dump.assert_not_called()

    def test_config_disallows_target_override(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "config.json"
            cfg = {"schema": 1, "pgpassFile": "/pgpass", "storageClient": "/client",
                   "storageConfig": "/storage.json", "workDirectory": "/work"}
            p.write_text(json.dumps(cfg))
            p.chmod(0o600)
            self.assertEqual(module.read_config(p)["pgpassFile"], Path("/pgpass"))
            p.write_text(json.dumps({**cfg, "database": "other"}))
            with self.assertRaises(ValueError):
                module.read_config(p)

if __name__ == "__main__":
    unittest.main()
