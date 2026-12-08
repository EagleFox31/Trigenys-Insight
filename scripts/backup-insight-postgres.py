#!/usr/bin/env python3
"""One-shot Insight PostgreSQL backup using the reviewed shared Storage client.
No scheduler, repository init, credential provisioning, restore or production migration.
Run only under an already approved, bounded host scope with a dedicated grant.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile

# Exact same reviewed client bytes as Virtual Learn; do not fork its transport.
STORAGE_CLIENT_SHA256 = "2f9d35f7653312cbfeddfd60065c420350d2d0e13fb379e7e91b521fc8aee986"
SOURCE_HOST = "ep-patient-tooth-b1e8sauc.c-5.eu-central-1.aws.neon.tech"
SOURCE_DB = "trigenys_insight"
SOURCE_ROLE = "trigenys_app"
SCOPE = ("insight", "postgres17")
MAX_ARCHIVE = 256 * 1024 * 1024

def require(condition, message):
    if not condition:
        raise ValueError(message)

def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

def private(path, directory=False):
    require(path.is_absolute() and path.resolve() == path, "private absolute path required")
    st = path.lstat()
    require((stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode))
            and st.st_uid == os.getuid() and st.st_mode & 0o077 == 0,
            "private owner-only path required")
    return path

def read_config(path):
    private(path)
    require(path.stat().st_size <= 8192, "configuration bounds")
    data = json.loads(path.read_text())
    require(set(data) == {"schema", "pgpassFile", "storageClient", "storageConfig", "workDirectory"}
            and data["schema"] == 1, "configuration schema")
    return {k: Path(v) for k, v in data.items() if k != "schema"}

def qualify_client(client, storage_config):
    require(client.is_absolute() and client.resolve() == client, "approved shared client required")
    st = client.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid in (0, os.getuid())
            and not st.st_mode & 0o022 and digest(client) == STORAGE_CLIENT_SHA256,
            "approved shared client required")
    # Reuse the shared kernel limit check before reading credentials or dumping.
    shared = runpy.run_path(str(client))
    require(shared["scope_bounded"](), "approved bounded backup scope required")
    private(storage_config)
    require(storage_config.stat().st_size <= 8192, "storage config bounds")
    cfg = json.loads(storage_config.read_text())
    require((cfg.get("tenant"), cfg.get("repository")) == SCOPE, "wrong shared Storage repository")
    # Validate via the actual client, including distinct private credentials.
    shared["config"](storage_config)

def run(args, *, env=None, timeout=60):
    r = subprocess.run(args, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    require(r.returncode == 0, "backup operation failed; private output withheld")
    return r.stdout

def dump_archive(pgpass, output):
    private(pgpass)
    require(pgpass.stat().st_size <= 8192, "pgpass bounds")
    pg_env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG", "LC_ALL") if k in os.environ}
    pg_env.update(PGHOST=SOURCE_HOST, PGPORT="5432", PGDATABASE=SOURCE_DB, PGUSER=SOURCE_ROLE,
                  PGPASSFILE=str(pgpass), PGSSLMODE="verify-full", PGSSLROOTCERT="system",
                  PGCONNECT_TIMEOUT="10", PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=120000")
    version = run(["pg_dump", "--version"], env=pg_env).decode()
    require(re.search(r"PostgreSQL\) 17(?:\.|\s|$)", version), "PostgreSQL 17 client required")
    # Limit file size before native dump; the child inherits the kernel scope.
    with output.open("xb") as archive:
        def file_limit():
            resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_ARCHIVE, MAX_ARCHIVE))
        result = subprocess.run(["pg_dump", "--format=custom", "--no-password", "--lock-wait-timeout=5s"],
                                env=pg_env, stdin=subprocess.DEVNULL, stdout=archive,
                                stderr=subprocess.DEVNULL, timeout=180, preexec_fn=file_limit)
        require(result.returncode == 0, "PostgreSQL dump failed; private output withheld")
        archive.flush()
        os.fsync(archive.fileno())
    require(0 < output.stat().st_size <= MAX_ARCHIVE, "archive size bounds")
    with output.open("rb") as archive:
        require(archive.read(5) == b"PGDMP", "invalid PostgreSQL archive")
    # Read TOC without connecting to any database.
    run(["pg_restore", "--list", str(output)], env=pg_env, timeout=30)

def verify_receipt(output, archive):
    lines = output.decode().splitlines()
    require(len(lines) == 2 and lines[1] == "TRIGENYS_OFFSITE_BACKUP_VERIFIED", "missing shared receipt")
    proof = json.loads(lines[0])
    checksum = digest(archive)
    require(proof.get("byteRoundTrip") is True and proof.get("fullRepositoryCheck") is True
            and proof.get("sha256") == {str(archive): checksum}
            and isinstance(proof.get("snapshot"), str)
            and re.fullmatch(r"[a-f0-9]{8,64}", proof["snapshot"]), "shared receipt mismatch")
    return {"snapshot": proof["snapshot"], "archiveSha256": checksum,
            "archiveBytes": archive.stat().st_size, "byteRoundTrip": True,
            "fullRepositoryCheck": True, "databaseRestoreVerified": False}

def backup(config):
    qualify_client(config["storageClient"], config["storageConfig"])
    work = private(config["workDirectory"], directory=True)
    require(shutil.disk_usage(work).free >= 2 * 1024**3, "insufficient private workspace")
    with tempfile.TemporaryDirectory(prefix="insight-pg-", dir=work) as directory:
        archive = Path(directory) / "insight-postgres17.dump"
        dump_archive(config["pgpassFile"], archive)
        output = run([sys.executable, str(config["storageClient"]), "--config", str(config["storageConfig"]),
                      "--backup", str(archive), "--tag", "insight-postgres17", "--full-check"], timeout=550)
        return verify_receipt(output, archive)

def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--execute", action="store_true", required=True)
    args = parser.parse_args()
    print(json.dumps(backup(read_config(args.config)), sort_keys=True))
    print("INSIGHT_OFFSITE_ARCHIVE_VERIFIED")
if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError, KeyError, TypeError):
        print("Insight backup stopped; private diagnostic withheld", file=sys.stderr)
        raise SystemExit(1)
