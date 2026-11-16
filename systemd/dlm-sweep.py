#!/usr/bin/env python3
"""dlm-sweep — keep every local WordPress site usable from every localhost port.

Wall clock aside, this exists because of one browser rule: **cookies are scoped by
host, not by port**. All of this machine's dev sites live on `localhost:<port>`, so
each one receives every other install's `wordpress_logged_in_*`, `wordpress_sec_*`,
`wp-settings-*` (plus WooCommerce/UTM) cookies. When the combined `Cookie` header
outgrows Apache's stock `LimitRequestFieldSize` (8190) the request is rejected with
`400 Bad Request - Size of a request header field exceeds server limit` before PHP
ever runs. Raising the limit is a ceiling, not a cure — the jar also has to shrink.

Two independent jobs:

  apache-limits
      For every project with a wordpress service, (a) write
      `docker/apache/conf-enabled/zz-request-limits.conf` into the project and
      bind-mount it from `docker-compose.yml`, so the raise survives any
      recreation, and (b) heal containers that are *already running* without that
      mount by copying the conf in with `docker exec` and reloading Apache with
      `apache2ctl graceful` — no recreate, no downtime. A path that is a directory
      (Docker silently creates one when the bind source is missing) is removed.

  cookies
      Prune `localhost` / `127.0.0.1` cookies from the Firefox profile so the
      header stops growing. Skipped while Firefox is running: writing to
      `cookies.sqlite` behind its back loses the write or corrupts the file.

Usage:
    dlm-sweep.py [apache-limits|cookies|all] [--dry-run] [--root DIR]

Exit status is 0 even when individual projects are skipped, so the systemd timer
never flaps; every skip is logged with its reason.
"""

from __future__ import annotations

import argparse
import glob
import os
import re
import sqlite3
import subprocess
import sys

CONF_RELATIVE = os.path.join("docker", "apache", "conf-enabled", "zz-request-limits.conf")
MOUNT_SOURCE = "./docker/apache/conf-enabled/zz-request-limits.conf"
MOUNT_TARGET = "/etc/apache2/conf-enabled/zz-request-limits.conf"
TEMPLATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "zz-request-limits.conf")

# Every host form a browser can use for a loopback dev site.
COOKIE_HOSTS = ("localhost", "127.0.0.1", "::1", "[::1]", ".localhost")
COOKIE_DB_GLOBS = (
    "~/snap/firefox/common/.mozilla/firefox/*/cookies.sqlite",
    "~/.mozilla/firefox/*/cookies.sqlite",
    "~/.var/app/org.mozilla.firefox/.mozilla/firefox/*/cookies.sqlite",
)


def log(section: str, message: str) -> None:
    print(f"[{section}] {message}", flush=True)


def run(cmd: list[str], stdin: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, input=stdin, capture_output=True, text=True)


def read_template() -> str:
    with open(TEMPLATE, encoding="utf-8") as handle:
        return handle.read()


def compose_files(root: str) -> list[str]:
    files: list[str] = []
    for pattern in ("*/docker-compose.yml", "*/docker-compose.yaml", "*/compose.y*ml"):
        files.extend(glob.glob(os.path.join(root, pattern)))
    return sorted(set(files))


def is_wordpress(compose_text: str) -> bool:
    if re.search(r"^\s*image:\s*\S*wordpress", compose_text, re.MULTILINE):
        return True
    # Built images (build: context: .) name no wordpress image, but still hand the
    # container a WordPress database.
    return "WORDPRESS_DB_HOST" in compose_text


def project_id(project: str, compose_text: str) -> str | None:
    env_path = os.path.join(project, ".env")
    if os.path.isfile(env_path):
        with open(env_path, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if line.strip().startswith("PROJECT_ID="):
                    value = line.split("=", 1)[1].strip().strip("\"'")
                    if value:
                        return value
    match = re.search(r"^\s*container_name:\s*(\S+)", compose_text, re.MULTILINE)
    if match and "$" not in match.group(1):
        return match.group(1)
    return os.path.basename(project)


def ensure_conf(project: str, body: str, dry_run: bool) -> bool:
    """Write the limits conf into the project. Returns True when it changed."""
    path = os.path.join(project, CONF_RELATIVE)

    # The original breakage: a missing bind source makes Docker create an empty
    # directory here, and the mount then fails with "not a directory".
    if os.path.isdir(path):
        try:
            os.rmdir(path)
            log("apache-limits", f"{project}: removed stray directory at {path}")
        except OSError as error:
            log("apache-limits", f"{project}: SKIP, {CONF_RELATIVE} is a directory ({error}); "
                                f"run: sudo rm -r {path}")
            return False

    if os.path.isfile(path):
        with open(path, encoding="utf-8") as handle:
            if handle.read() == body:
                return False

    if dry_run:
        log("apache-limits", f"{project}: would write {CONF_RELATIVE}")
        return True

    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(body)
    log("apache-limits", f"{project}: wrote {CONF_RELATIVE}")
    return True


def ensure_mount(project: str, compose_text: str, dry_run: bool) -> bool:
    """Bind-mount the conf from docker-compose.yml. Returns True when it changed."""
    if "zz-request-limits" in compose_text:
        return False

    mount_line = f"- {MOUNT_SOURCE}:{MOUNT_TARGET}:ro"
    volumes = re.search(r"^(?P<indent>[ \t]+)volumes:[ \t]*\n", compose_text, re.MULTILINE)

    if volumes:
        indent = volumes.group("indent") + "  "
        insert_at = volumes.end()
        new_text = compose_text[:insert_at] + f"{indent}{mount_line}\n" + compose_text[insert_at:]
    else:
        # No volumes key yet: attach one to the wordpress service, right after the
        # container_name that every project here already declares.
        anchor = re.search(r"^(?P<indent>[ \t]+)container_name:.*\n", compose_text, re.MULTILINE)
        if not anchor:
            log("apache-limits", f"{project}: SKIP, no volumes: or container_name: found in compose file")
            return False
        indent = anchor.group("indent")
        block = f"{indent}volumes:\n{indent}  {mount_line}\n"
        new_text = compose_text[: anchor.end()] + block + compose_text[anchor.end():]

    if dry_run:
        log("apache-limits", f"{project}: would add the limits mount to docker-compose.yml")
        return True

    path = os.path.join(project, "docker-compose.yml")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(new_text)
    log("apache-limits", f"{project}: added limits mount to docker-compose.yml")
    return True


def heal_running(name: str, body: str, dry_run: bool) -> None:
    """Copy the conf into an already-running container and reload Apache."""
    state = run(["docker", "inspect", "--format",
                 "{{.State.Running}}|{{range .Mounts}}{{.Destination}};{{end}}", name])
    if state.returncode != 0:
        log("apache-limits", f"{name}: no container yet (fix applies on next up)")
        return

    running, _, destinations = state.stdout.partition("|")
    if running.strip() != "true":
        log("apache-limits", f"{name}: stopped (compose mount applies on next up)")
        return
    if MOUNT_TARGET in destinations:
        log("apache-limits", f"{name}: already running with the limits mount")
        return
    if dry_run:
        log("apache-limits", f"{name}: would inject the conf and reload Apache")
        return

    # Idempotent: a previous run (or the compose mount) may already have put the
    # same conf there; reloading Apache again every day would be pointless churn.
    existing = run(["docker", "exec", "-u", "0", name,
                    "sh", "-c", f"cat {MOUNT_TARGET} 2>/dev/null"])
    if existing.returncode == 0 and existing.stdout == body:
        log("apache-limits", f"{name}: conf already in place without a mount "
                             f"(the compose mount applies on the next recreate)")
        return

    write = run(["docker", "exec", "-i", "-u", "0", name,
                 "sh", "-c", f"cat > {MOUNT_TARGET}"], stdin=body)
    if write.returncode != 0:
        log("apache-limits", f"{name}: SKIP, cannot write {MOUNT_TARGET} "
                             f"({write.stderr.strip() or 'unknown error'})")
        return

    for control in ("apache2ctl", "apachectl"):
        reload = run(["docker", "exec", "-u", "0", name, control, "graceful"])
        if reload.returncode == 0:
            log("apache-limits", f"{name}: injected conf and reloaded Apache ({control} graceful)")
            return
    log("apache-limits", f"{name}: conf injected but Apache reload failed "
                         f"(not an Apache container?) — it takes effect on next start")


def apache_limits(root: str, dry_run: bool) -> None:
    body = read_template()
    projects = 0
    for compose_path in compose_files(root):
        project = os.path.dirname(compose_path)
        with open(compose_path, encoding="utf-8", errors="replace") as handle:
            compose_text = handle.read()
        if not is_wordpress(compose_text):
            continue

        projects += 1
        ensure_conf(project, body, dry_run)
        ensure_mount(project, compose_text, dry_run)

        name = project_id(project, compose_text)
        if name:
            heal_running(name, body, dry_run)
    log("apache-limits", f"checked {projects} WordPress project(s) under {root}")


def firefox_running() -> bool:
    if run(["pgrep", "-x", "firefox"]).returncode == 0:
        return True
    return run(["pgrep", "-f", "/snap/firefox/"]).returncode == 0


def cookie_databases(root: str) -> list[str]:
    found: list[str] = []
    for pattern in COOKIE_DB_GLOBS:
        found.extend(glob.glob(os.path.join(root, pattern) if not pattern.startswith("~")
                               else os.path.expanduser(pattern)))
    return sorted(set(found))


def prune_cookies(db_path: str, dry_run: bool) -> None:
    placeholders = ",".join("?" for _ in COOKIE_HOSTS)
    query = f"SELECT COUNT(*) FROM moz_cookies WHERE host_key IN ({placeholders})"
    delete = f"DELETE FROM moz_cookies WHERE host_key IN ({placeholders})"

    try:
        connection = sqlite3.connect(f"file:{db_path}?mode=rw", uri=True, timeout=5)
        try:
            count = connection.execute(query, COOKIE_HOSTS).fetchone()[0]
            if not count:
                log("cookies", f"{db_path}: no localhost cookies")
                return
            if dry_run:
                log("cookies", f"{db_path}: would delete {count} localhost cookie(s)")
                return
            connection.execute(delete, COOKIE_HOSTS)
            connection.commit()
            log("cookies", f"{db_path}: deleted {count} localhost cookie(s)")
        finally:
            connection.close()
    except sqlite3.Error as error:
        log("cookies", f"{db_path}: SKIP ({error})")


def cookies(root: str, dry_run: bool) -> None:
    if firefox_running():
        log("cookies", "SKIP, Firefox is running — cookie store is locked; "
                       "the next run will prune when it is closed")
        return

    databases = cookie_databases(root)
    if not databases:
        log("cookies", f"no Firefox cookie database found under {root}")
        return
    for db_path in databases:
        prune_cookies(db_path, dry_run)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        prog="dlm-sweep.py",
        description="Keep localhost WordPress containers browsable and prune localhost cookies.",
    )
    parser.add_argument("task", nargs="?", default="all",
                        choices=("apache-limits", "cookies", "all"))
    parser.add_argument("--root", default=os.path.expanduser("~"),
                        help="directory holding the project folders (default: $HOME)")
    parser.add_argument("--dry-run", action="store_true", help="report, change nothing")
    args = parser.parse_args(argv)

    if not os.path.isfile(TEMPLATE):
        log("apache-limits", f"missing template {TEMPLATE}")
        return 1

    if args.task in ("apache-limits", "all"):
        apache_limits(args.root, args.dry_run)
    if args.task in ("cookies", "all"):
        cookies(args.root, args.dry_run)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))