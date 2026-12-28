from __future__ import annotations

import ast
import configparser
import os
import shlex
import subprocess
import tempfile
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parents[1]
PRUNE_SCRIPT = BASE_DIR / "scripts" / "prune_data_backups.sh"
NGINX_CONFIG = BASE_DIR / "deploy" / "nginx" / "rollthedice.conf"


class ReleaseDeploymentTestCase(unittest.TestCase):
    def test_all_root_file_response_assets_and_manifest_routes_are_copied_into_image(self):
        # Inspect the actual route definitions without importing the application
        # or opening its database. Checkout HTTP tests cannot detect files that
        # exist locally but are omitted from the production image.
        application = ast.parse((BASE_DIR / "app" / "main.py").read_text(encoding="utf-8"))
        manifests = set()
        root_files = set()
        for node in ast.walk(application):
            if not isinstance(node, ast.Call):
                continue
            if (isinstance(node.func, ast.Attribute) and node.func.attr == "get"
                    and isinstance(node.func.value, ast.Name) and node.func.value.id == "app"
                    and node.args and isinstance(node.args[0], ast.Constant)
                    and isinstance(node.args[0].value, str) and node.args[0].value.endswith(".webmanifest")):
                manifests.add(node.args[0].value.removeprefix("/"))
            if isinstance(node.func, ast.Name) and node.func.id == "FileResponse":
                for path in ast.walk(node):
                    if (isinstance(path, ast.BinOp) and isinstance(path.op, ast.Div)
                            and isinstance(path.left, ast.Name) and path.left.id == "BASE"
                            and isinstance(path.right, ast.Constant) and isinstance(path.right.value, str)):
                        root_files.add(path.right.value)
        self.assertEqual(manifests, {
            "manifest.webmanifest", "manifest-en.webmanifest",
            "zilch-manifest.webmanifest", "zilch-manifest-en.webmanifest",
            "hausdepp-manifest.webmanifest", "hausdepp-manifest-en.webmanifest",
        })
        copies = {
            tuple(shlex.split(line)[1:])
            for line in (BASE_DIR / "Dockerfile").read_text(encoding="utf-8").splitlines()
            if line.startswith("COPY ")
        }
        for filename in sorted(root_files | manifests):
            with self.subTest(filename=filename):
                self.assertTrue((BASE_DIR / filename).is_file())
                self.assertIn((filename, f"/app/{filename}"), copies,
                              f"Root FileResponse asset is missing from the production image: {filename}")
        # All other page, worker, icon and version files live under app/.
        self.assertIn(("app", "/app/app"), copies)

    def _run_deployment(self, directory, **flags):
        source = (BASE_DIR / "scripts" / "deploy_zdwa.sh").read_text(encoding="utf-8")
        remote = source.split("<<'REMOTE_SCRIPT'\n", 1)[1].rsplit("\nREMOTE_SCRIPT", 1)[0]
        # Run the real remote shell with command doubles: no SSH, Docker,
        # production database, external notification or real wait is involved.
        doubles = r'''
git() {
  case "$1" in
    status) return 0 ;;
    rev-parse)
      if [[ "$2" == "--git-path" ]]; then printf '%s\n' .deployment-marker;
      else printf '%s\n' "$DEPLOY_HEAD"; fi ;;
    pull) DEPLOY_HEAD="$NEW_REVISION" ;;
  esac
}
sudo() {
  if [[ "$DRAIN_EXEC_STDIN" == "1" && "$*" == *"docker compose exec"* && "$*" != *"app.release_push"* ]]; then
    # Like interactive Compose exec, actively read inherited SSH stdin. A
    # missing /dev/null redirect drains the remote bash -s script and can
    # produce a false successful exit without deploying or updating its marker.
    consumed_input="$(cat)"
    if [[ -n "$consumed_input" ]]; then echo "CONSUMED_DEPLOY_STDIN:$*" >&2; fi
  fi
  case "$*" in
    *"docker compose build"*) echo BUILD; return "$BUILD_FAIL" ;;
    *"docker compose up"*) echo RECREATE; echo "COMPOSE_ARGS:$*"; return "$RECREATE_FAIL" ;;
    *"docker compose ps --status running"*) echo rollthedice; return "$PS_FAIL" ;;
    *"docker compose stop"*) echo STOP >&2 ;;
    *"docker compose start"*) echo RECOVER_START >&2 ;;
    *"docker compose exec"*"python -c"*) return "$CAPABILITY_STATUS" ;;
    *"docker compose exec"*"deployment_notice announce"*) echo NOTICE; return "$ANNOUNCE_FAIL" ;;
    *"docker compose exec"*"deployment_notice clear"*) echo CLEAR ;;
    *"docker compose exec"*"app.release_push"*) echo "PUBLISH:$(cat)"; return "$QUEUE_FAIL" ;;
    *"cp -a data"*) echo BACKUP; return "$BACKUP_FAIL" ;;
    *"prune_data_backups.sh"*) echo RETENTION ;;
    *"backup_data.py --status"*) echo DAILY_STATUS; return "$DAILY_STATUS_FAIL" ;;
  esac
  return 0
}
python3() {
  if [[ "$1" == "scripts/prepare_release_notice.py" ]]; then
    echo "BASE:$3" >&2
    printf '%s\n' '{"skip":true}'
  elif [[ "$1" == "scripts/verify_public_release.py" ]]; then
    echo PUBLIC_SMOKE
    return "$PUBLIC_FAIL"
  fi
}
curl() { echo HEALTH >&2; return "$HEALTH_FAIL"; }
sleep() { echo "WAIT:$*"; if [[ "$CANCEL_WAIT" == "1" ]]; then kill -TERM "$$"; fi; }
'''
        defaults = {name: "0" for name in ("BUILD_FAIL", "RECREATE_FAIL", "HEALTH_FAIL", "PUBLIC_FAIL", "QUEUE_FAIL",
                                           "ANNOUNCE_FAIL", "BACKUP_FAIL", "CAPABILITY_STATUS", "CANCEL_WAIT", "PS_FAIL", "DRAIN_EXEC_STDIN",
                                           "DAILY_STATUS_FAIL")}
        return subprocess.run(["bash", "-s"], input=doubles + remote, capture_output=True, text=True,
                              env={**os.environ, **defaults, "FOUNDER_USER_ID": "2", "REMOTE_DIR": str(directory),
                                   "BRANCH": "master", "DEPLOY_HEAD": "b" * 40, "NEW_REVISION": "b" * 40, **flags})

    def test_release_is_published_only_after_build_and_health_and_marker_survives_retries(self):
        old, new = "a" * 40, "b" * 40
        for failure in ("BUILD_FAIL", "PS_FAIL", "ANNOUNCE_FAIL", "BACKUP_FAIL", "RECREATE_FAIL", "HEALTH_FAIL", "PUBLIC_FAIL", "QUEUE_FAIL", None):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                marker = root / ".deployment-marker"
                marker.write_text(old + "\n", encoding="utf-8")
                (root / "data").mkdir()
                result = self._run_deployment(root, **({failure: "1"} if failure else {}))
                self.assertIn(f"BASE:{old}", result.stderr)
                self.assertEqual(result.returncode == 0, failure is None, result.stdout + result.stderr)
                self.assertEqual(marker.read_text(encoding="utf-8").strip(), new if failure is None else old)
                if failure in ("BUILD_FAIL", "PS_FAIL", "ANNOUNCE_FAIL"):
                    self.assertNotIn("STOP", result.stderr)
                    self.assertNotIn("BACKUP", result.stdout)
                    self.assertNotIn("RECREATE", result.stdout)
                if failure in ("BACKUP_FAIL", "RECREATE_FAIL"):
                    self.assertIn("RECOVER_START", result.stderr)
                if failure not in (None, "QUEUE_FAIL"):
                    self.assertNotIn("PUBLISH", result.stdout)
                if failure:
                    self.assertNotIn("RETENTION", result.stdout)
                    self.assertNotIn("DAILY_STATUS", result.stdout)
                else:
                    self.assertIn("env ROLLTHEDICE_FOUNDER_USER_ID=2 docker compose up -d --no-build", result.stdout)
                    self.assertIn("STOP", result.stderr)
                    self.assertIn("HEALTH", result.stderr)
                    self.assertIn('PUBLISH:{"skip":true}', result.stdout)
                    steps = ["BUILD", "NOTICE", "WAIT:30", "BACKUP", "RECREATE", "CLEAR", "PUBLIC_SMOKE", "PUBLISH", "RETENTION",
                             "DAILY_STATUS"]
                    self.assertNotIn("daily data backup", result.stderr)
                    offsets = [result.stdout.index(step) for step in steps]
                    self.assertEqual(offsets, sorted(offsets))

    def test_overdue_daily_backup_is_reported_without_failing_the_completed_rollout(self):
        old, new = "a" * 40, "b" * 40
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            marker = root / ".deployment-marker"
            marker.write_text(old + "\n", encoding="utf-8")
            (root / "data").mkdir()
            result = self._run_deployment(root, DAILY_STATUS_FAIL="5")
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(marker.read_text(encoding="utf-8").strip(), new)
            self.assertLess(result.stdout.index("RETENTION"), result.stdout.index("DAILY_STATUS"))
            self.assertIn("WARNING: the daily data backup is missing or overdue", result.stderr)

    def test_old_notice_capability_requires_explicit_first_installation_override(self):
        for capability, bootstrap, succeeds in (("42", "0", False), ("42", "1", True), ("1", "1", False)):
            with self.subTest(capability=capability, bootstrap=bootstrap), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "data").mkdir()
                result = self._run_deployment(root, CAPABILITY_STATUS=capability, ALLOW_NOTICE_BOOTSTRAP=bootstrap)
                self.assertEqual(result.returncode == 0, succeeds, result.stdout + result.stderr)
                self.assertNotIn("NOTICE\n", result.stdout)
                if succeeds:
                    self.assertIn("old version cannot deliver rollout notices", result.stdout)
                    self.assertIn("WAIT:30", result.stdout)
                    self.assertIn("STOP", result.stderr)
                else:
                    self.assertNotIn("STOP", result.stderr)
                    self.assertNotIn("RECREATE", result.stdout)

    def test_interactive_compose_reads_cannot_consume_the_remaining_remote_deployment_script(self):
        for capability in ("0", "42"):
            with self.subTest(capability=capability), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                marker = root / ".deployment-marker"
                marker.write_text("a" * 40 + "\n", encoding="utf-8")
                (root / "data").mkdir()
                result = self._run_deployment(root, DRAIN_EXEC_STDIN="1", CAPABILITY_STATUS=capability,
                                              ALLOW_NOTICE_BOOTSTRAP="1")
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertNotIn("CONSUMED_DEPLOY_STDIN", result.stderr)
                self.assertIn("WAIT:30", result.stdout)
                self.assertIn("STOP", result.stderr)
                steps = ["BUILD", "BACKUP", "RECREATE", "PUBLIC_SMOKE", "PUBLISH", "RETENTION"]
                offsets = [result.stdout.index(step) for step in steps]
                self.assertEqual(offsets, sorted(offsets))
                self.assertIn('PUBLISH:{"skip":true}', result.stdout, "the intentional release JSON pipe must remain readable")
                self.assertEqual(marker.read_text(encoding="utf-8").strip(), "b" * 40)

    def test_notice_cleanup_during_cancellation_also_closes_inherited_script_input(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "data").mkdir()
            result = self._run_deployment(root, DRAIN_EXEC_STDIN="1", CANCEL_WAIT="1")
            self.assertEqual(result.returncode, 143)
            self.assertIn("CLEAR", result.stdout)
            self.assertNotIn("CONSUMED_DEPLOY_STDIN", result.stderr)
            self.assertNotIn("STOP", result.stderr)
            self.assertNotIn("PUBLISH", result.stdout)

    def test_cancelling_the_warning_clears_it_without_stopping_the_service(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "data").mkdir()
            result = self._run_deployment(root, CANCEL_WAIT="1")
            self.assertEqual(result.returncode, 143)
            self.assertIn("NOTICE", result.stdout)
            self.assertIn("CLEAR", result.stdout)
            self.assertNotIn("STOP", result.stderr)
            self.assertNotIn("RECOVER_START", result.stderr)
            self.assertNotIn("RECREATE", result.stdout)
            self.assertNotIn("PUBLISH", result.stdout)

    def test_founder_binding_rejects_names_and_shell_input_before_ssh(self):
        for invalid in ("Mani", "0", "-1", "2;exit", "2 3"):
            with self.subTest(value=invalid):
                result = subprocess.run(
                    [str(BASE_DIR / "scripts" / "deploy_zdwa.sh")], capture_output=True, text=True,
                    env={**os.environ, "FOUNDER_USER_ID": invalid},
                )
                self.assertEqual(result.returncode, 2)
                self.assertIn("FOUNDER_USER_ID must be a positive account ID", result.stderr)

    def test_notice_bootstrap_rejects_invalid_flag_before_ssh(self):
        result = subprocess.run([str(BASE_DIR / "scripts" / "deploy_zdwa.sh")], capture_output=True, text=True,
                                env={**os.environ, "ALLOW_NOTICE_BOOTSTRAP": "sometimes"})
        self.assertEqual(result.returncode, 2)
        self.assertIn("ALLOW_NOTICE_BOOTSTRAP must be 0 or 1", result.stderr)


class BackupRetentionTestCase(unittest.TestCase):
    def test_pruning_keeps_latest_five_deployment_backups(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            backup_root = Path(temporary_directory)
            backup_names = [f"data.backup-202608{day:02d}-120000" for day in range(1, 8)]
            for backup_name in backup_names:
                (backup_root / backup_name).mkdir()
            manual_archive = backup_root / "data.backup-20260801-manual"
            manual_archive.mkdir()

            environment = {**os.environ, "BACKUP_ROOT": str(backup_root)}
            dry_run = subprocess.run(
                [str(PRUNE_SCRIPT)],
                check=True,
                capture_output=True,
                text=True,
                env=environment,
            )
            self.assertIn("Dry run only", dry_run.stdout)
            self.assertTrue(all((backup_root / name).is_dir() for name in backup_names))

            applied = subprocess.run(
                [str(PRUNE_SCRIPT)],
                check=True,
                capture_output=True,
                text=True,
                env={**environment, "APPLY": "1"},
            )
            self.assertIn("Removed 2 old backups; kept the newest 5", applied.stdout)
            self.assertFalse((backup_root / backup_names[0]).exists())
            self.assertFalse((backup_root / backup_names[1]).exists())
            self.assertTrue(all((backup_root / name).is_dir() for name in backup_names[2:]))
            self.assertTrue(manual_archive.is_dir())

    def test_pruning_rejects_invalid_retention(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            result = subprocess.run(
                [str(PRUNE_SCRIPT)],
                capture_output=True,
                text=True,
                env={**os.environ, "BACKUP_ROOT": temporary_directory, "KEEP": "0"},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("KEEP must be a positive integer", result.stderr)


class DailyBackupTimerTestCase(unittest.TestCase):
    SERVICE = BASE_DIR / "deploy" / "systemd" / "rollthedice-backup.service"
    TIMER = BASE_DIR / "deploy" / "systemd" / "rollthedice-backup.timer"
    INSTALLER = BASE_DIR / "scripts" / "install_backup_timer.sh"

    @staticmethod
    def _unit(path):
        parser = configparser.ConfigParser(interpolation=None, strict=True)
        parser.optionxform = str
        parser.read_string(path.read_text(encoding="utf-8"))
        return parser

    def test_timer_runs_every_night_and_catches_up_after_downtime(self):
        timer = self._unit(self.TIMER)
        self.assertEqual(timer["Timer"]["OnCalendar"], "*-*-* 04:30:00 Europe/Zurich")
        self.assertEqual(timer["Timer"]["Persistent"], "true")
        self.assertEqual(timer["Install"]["WantedBy"], "timers.target")
        self.assertNotIn("Unit", timer["Timer"])  # the timer starts the service of the same name

    def test_service_runs_the_isolated_backup_with_write_access_to_two_directories_only(self):
        service = self._unit(self.SERVICE)["Service"]
        command = shlex.split(service["ExecStart"])
        self.assertEqual(command[:3], ["/usr/bin/python3", "-I", "/home/manuel/RollTheDice/scripts/backup_data.py"])
        self.assertEqual(command[3:], ["--data", "/home/manuel/RollTheDice/data", "--target", "/var/backups/rollthedice",
                                       "--keep-days", "30"])
        self.assertEqual(service["Type"], "oneshot")
        self.assertEqual({key: service[key] for key in ("PrivateNetwork", "NoNewPrivileges", "ProtectSystem", "ProtectHome")},
                         {"PrivateNetwork": "yes", "NoNewPrivileges": "yes", "ProtectSystem": "strict",
                          "ProtectHome": "read-only"})
        self.assertEqual(service["ReadWritePaths"].split(), ["/var/backups/rollthedice", "/home/manuel/RollTheDice/data"])
        self.assertTrue((BASE_DIR / "scripts" / "backup_data.py").is_file())

    def test_deployment_reports_the_same_archive_directory_that_the_service_writes(self):
        target = shlex.split(self._unit(self.SERVICE)["Service"]["ExecStart"])
        target = target[target.index("--target") + 1]
        deployment = (BASE_DIR / "scripts" / "deploy_zdwa.sh").read_text(encoding="utf-8")
        self.assertIn(f"scripts/backup_data.py --status --target {target} --max-age-hours 36 </dev/null", deployment)
        # The installer reads the directory from the unit instead of repeating it.
        self.assertNotIn(target, self.INSTALLER.read_text(encoding="utf-8"))

    def _checkout(self, root, *, analyze_status=0):
        """A stand-in checkout whose service starts its own script; privileged tools only log."""
        checkout = (root / "checkout").resolve()
        (checkout / "scripts").mkdir(parents=True)
        (checkout / "deploy" / "systemd").mkdir(parents=True)
        (checkout / "scripts" / "backup_data.py").write_text("", encoding="utf-8")
        service = self.SERVICE.read_text(encoding="utf-8")
        self.assertIn("/home/manuel/RollTheDice/scripts/backup_data.py", service)
        (checkout / "deploy" / "systemd" / self.SERVICE.name).write_text(
            service.replace("/home/manuel/RollTheDice/scripts/backup_data.py", str(checkout / "scripts" / "backup_data.py")),
            encoding="utf-8")
        (checkout / "deploy" / "systemd" / self.TIMER.name).write_text(self.TIMER.read_text(encoding="utf-8"), encoding="utf-8")
        tools, log = root / "tools", root / "calls.log"
        tools.mkdir()
        log.write_text("", encoding="utf-8")
        for name, status in (("sudo", 0), ("systemctl", 0), ("systemd-analyze", analyze_status)):
            tool = tools / name
            tool.write_text(f'#!/bin/sh\nprintf \'%s\\n\' "{name} $*" >> "{log}"\nexit {status}\n', encoding="utf-8")
            tool.chmod(0o755)
        (root / "units").mkdir()
        environment = {**os.environ, "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}", "UNIT_DIR": str(root / "units")}
        environment.pop("APPLY", None)
        return checkout, environment, log

    def _install(self, checkout, environment, **overrides):
        return subprocess.run(["bash", str(self.INSTALLER)], cwd=checkout, capture_output=True, text=True,
                              env={**environment, **overrides})

    def test_installer_changes_nothing_without_explicit_apply(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            checkout, environment, log = self._checkout(root)
            result = self._install(checkout, environment)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("Dry run only", result.stdout)
            self.assertIn(f"Install:   {root / 'units' / 'rollthedice-backup.timer'}", result.stdout)
            calls = log.read_text(encoding="utf-8").splitlines()
            self.assertEqual([call.split()[0] for call in calls], ["systemd-analyze"])
            self.assertEqual(list((root / "units").iterdir()), [])
            self.assertIn("Archive directory: /var/backups/rollthedice (root only)", result.stdout)

    def test_installer_creates_the_private_directory_then_installs_and_enables_the_timer(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            checkout, environment, log = self._checkout(root)
            result = self._install(checkout, environment, APPLY="1")
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            units, source = root / "units", checkout / "deploy" / "systemd"
            self.assertEqual(log.read_text(encoding="utf-8").splitlines(), [
                "systemd-analyze verify --recursive-errors=no deploy/systemd/rollthedice-backup.service "
                "deploy/systemd/rollthedice-backup.timer",
                "sudo -n install -d -m 0700 -o root -g root /var/backups/rollthedice",
                f"sudo -n install -m 0644 -o root -g root deploy/systemd/rollthedice-backup.service {units}/rollthedice-backup.service",
                f"sudo -n install -m 0644 -o root -g root deploy/systemd/rollthedice-backup.timer {units}/rollthedice-backup.timer",
                "sudo -n systemctl daemon-reload",
                "sudo -n systemctl enable --now rollthedice-backup.timer",
                "systemctl list-timers rollthedice-backup.timer --no-pager",
            ])
            self.assertTrue(source.is_dir())

    def test_installer_refuses_invalid_units_a_foreign_checkout_and_an_unknown_switch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            checkout, environment, log = self._checkout(root, analyze_status=1)
            rejected = self._install(checkout, environment, APPLY="1")
            self.assertNotEqual(rejected.returncode, 0)
            self.assertNotIn("sudo", log.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            checkout, environment, log = self._checkout(root)
            # The real units name the production path, which is not this directory.
            foreign = self._install(checkout, environment, APPLY="1", SOURCE_DIR=str(BASE_DIR / "deploy" / "systemd"))
            self.assertEqual(foreign.returncode, 1)
            self.assertIn("Run this from the checkout that the service starts", foreign.stderr)
            unknown = self._install(checkout, environment, APPLY="yes")
            self.assertEqual(unknown.returncode, 2)
            self.assertEqual(log.read_text(encoding="utf-8"), "")
            # A unit whose sandbox does not open the directory it writes to would never start.
            service = checkout / "deploy" / "systemd" / self.SERVICE.name
            original = service.read_text(encoding="utf-8")
            service.write_text(original.replace(
                "ReadWritePaths=/var/backups/rollthedice ", "ReadWritePaths=/var/backups/rollthedice\t"), encoding="utf-8")
            tabbed = self._install(checkout, environment)
            self.assertEqual(tabbed.returncode, 0, tabbed.stderr)  # systemd separates the paths by any whitespace
            service.write_text(original, encoding="utf-8")
            log.write_text("", encoding="utf-8")
            # A path that differs in one character only is a different directory, not a pattern match.
            service.write_text(service.read_text(encoding="utf-8").replace(
                "ReadWritePaths=/var/backups/rollthedice ", "ReadWritePaths=/var/backupsXrollthedice "), encoding="utf-8")
            mismatch = self._install(checkout, environment, APPLY="1")
            self.assertEqual(mismatch.returncode, 1)
            self.assertIn("names no writable absolute --target directory", mismatch.stderr)
            self.assertEqual(log.read_text(encoding="utf-8"), "")


class NginxAvatarUploadLimitTestCase(unittest.TestCase):
    def test_proxy_limit_cannot_be_lower_than_the_avatar_source_limit(self):
        source = NGINX_CONFIG.read_text(encoding="utf-8")
        self.assertIn("client_max_body_size 10m;", source)
