"""Exercise deployment order with local Terraform/CLI fixtures; no AWS calls."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


class DeploymentOrderTest(unittest.TestCase):
    def assert_waits_for_state_lock(self, calls):
        # A merge-queue CI plan can hold the shared DEV state lock (#738).
        locking = [call for call in calls if call[0] == 'terraform' and ('plan' in call or 'apply' in call)]
        self.assertTrue(locking)
        for call in locking:
            self.assertIn('-lock-timeout=10m', call)

    def run_deploy(self, environment='dev', unsafe=False, fail_bootstrap=False, unsafe_backup=False,
                   mfa_update=True, sms='create', upgrade=False, e2e='', tf_wrapper=False, sign_in='disabled'):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'scripts').mkdir()
            (root / 'bin').mkdir()
            (root / 'scripts/ci').mkdir()
            shutil.copy(Path(__file__).parent / 'ci/check_backup_plan.py', root / 'scripts/ci/check_backup_plan.py')
            for name in ('deploy_passkey_infrastructure.sh', 'configure_passkey_mfa.py', 'rotate_dev_access.py'):
                shutil.copy(Path(__file__).parent / name, root / 'scripts' / name)
            wrapper = '''import json, os, sys
from pathlib import Path
args = sys.argv[1:]
kind = Path(sys.argv[0]).name
# Keep clock reads out of the deployment command trace.
if kind == 'python3' and args[:2] == ['-S', '-c']:
    print(0)
    sys.exit(0)
with open(os.environ['CALL_LOG'], 'a') as log:
    log.write(json.dumps([kind, *args]) + '\\n')
if kind == 'python3':
    if '--require-production-mfa' in args and os.environ['FAIL_MFA_BOOTSTRAP'] == 'true':
        sys.exit(1)
    if args[0].endswith('rotate_dev_access.py') and os.environ['E2E']:
        os.execv(os.environ['REAL_PYTHON'], [os.environ['REAL_PYTHON'], *args])
    if '--check-plan' in args or '--check-sms-recovery-plan' in args or args[0].endswith('check_backup_plan.py'):
        os.execv(os.environ['REAL_PYTHON'], [os.environ['REAL_PYTHON'], *args])
    if '--inspect-tier' in args: print(os.environ['UPGRADE'])
    if '--inspect-mfa' in args: print(os.environ['MFA_UPDATE'])
elif 'apply' in args and args[-1].endswith('sms-recovery'):
    Path(os.environ['RESTORED']).touch()
elif 'show' in args:
    sms = os.environ['SMS']
    if Path(os.environ['RESTORED']).exists() and sms != 'persistent':
        sms = 'no-op'
    if sms == 'persistent': sms = 'create'
    changes = [{'address': address, 'mode': 'managed', 'change': {'actions': [sms]}}
        for address in ('aws_iam_role.legacy_cognito_sms', 'aws_iam_role_policy.legacy_cognito_sms')]
    if args[-1].endswith('sms-recovery'):
        if os.environ['UNSAFE_PLAN'] == 'true':
            changes.append({'address': 'module.auth.aws_cognito_user_pool.main', 'change': {'actions': ['update']}})
    else:
        if '-chdir=' in args[0] and args[0].endswith('/prd'): changes = []
        changes.append({'address': 'module.auth.aws_cognito_user_pool.main', 'change': {
            'actions': ['no-op'], 'before': {'mfa_configuration': 'ON'}, 'after': {'mfa_configuration': 'ON'}}})
    if os.environ['E2E'] and not args[-1].endswith('sms-recovery'):
        # Fictitious generations: SSM holds B; the generator still holds A.
        auth = 'module.auth.'
        user = {'username': 'test-user', 'user_pool_id': 'test-pool', 'enabled': False, 'password': 'fixture-a', 'sub': 'fixture-sub',
                'last_modified_date': '2026-01-15T00:00:00Z'}
        # Sign-in transitions (fictitious): before/after enabled and the reviewed approval
        # ("<UTC issue time> <reason>"; the second generation follows the user's last change).
        before_user, after_user, approval = dict(user), dict(user), None
        if os.environ['E2E'] in ('reenable-approved', 'reenable-unapproved', 'reenable-with-extra'):
            after_user['enabled'] = True
            old, new = '2026-01-01T00:00:00Z fixture-approval', '2026-02-01T00:00:00Z fixture-approval'
            new = old if os.environ['E2E'] == 'reenable-unapproved' else new
            approval = {'actions': ['update' if new != old else 'no-op'],
                        'before': {'input': old}, 'after': {'input': new}}
            if os.environ['E2E'] == 'reenable-with-extra':
                # A module-wide dependency once deferred these reads into unknown updates.
                changes.append({'address': 'module.lambda.aws_lambda_function.fixture', 'change': {'actions': ['update']}})
        elif os.environ['E2E'] == 'stay-enabled':
            before_user['enabled'] = after_user['enabled'] = True
        ssm = {'name': 'fixture-name', 'type': 'SecureString', 'value': 'fixture-b'}
        email = {'name': 'fixture-email', 'type': 'SecureString', 'value': 'test-user'}
        after_ssm = dict(ssm, value='fixture-a') if os.environ['E2E'] == 'ssm-rewrite' else ssm
        changes += [
            {'address': auth + 'random_password.e2e_admin[0]', 'change': {'actions': ['no-op'], 'before': {'result': 'fixture-a'}, 'after': {'result': 'fixture-a'}}},
            {'address': auth + 'aws_cognito_user.e2e_admin[0]', 'change': {
                'actions': ['no-op' if before_user == after_user else 'update'], 'before': before_user, 'after': after_user}},
            {'address': auth + 'aws_cognito_user_in_group.e2e_admin[0]', 'change': {'actions': ['no-op']}},
            {'address': auth + 'aws_ssm_parameter.e2e_admin_password[0]', 'change': {
                'actions': ['update' if after_ssm != ssm else 'no-op'], 'before': ssm, 'after': after_ssm}},
            {'address': auth + 'aws_ssm_parameter.e2e_admin_email[0]', 'change': {'actions': ['no-op'], 'before': email, 'after': email}},
        ]
        if approval:
            changes.append({'address': 'terraform_data.e2e_admin_sign_in_approval', 'change': approval})
    if os.environ['UNSAFE_BACKUP'] == 'true':
        changes.append({'address': 'module.content_backup.aws_s3_bucket.backup', 'type': 'aws_s3_bucket', 'change': {'actions': ['delete', 'create']}})
    print(json.dumps({'format_version': '1.2', 'resource_changes': changes}))
'''
            for name in ('terraform', 'python3'):
                executable = root / 'bin' / name
                executable.write_text(f'#!{sys.executable}\n' + wrapper)
                executable.chmod(0o755)
            if tf_wrapper:
                # hashicorp/setup-terraform installs the real binary as terraform-bin
                (root / 'bin/terraform-bin').write_text('#!/bin/sh\nexit 0\n')
                (root / 'bin/terraform-bin').chmod(0o755)
            log = root / 'calls.jsonl'
            log.touch()
            result = subprocess.run(['bash', str(root / 'scripts/deploy_passkey_infrastructure.sh'), environment],
                env={**os.environ, 'PATH': f'{root / "bin"}{os.pathsep}{os.environ["PATH"]}',
                     'REAL_PYTHON': sys.executable, 'CALL_LOG': str(log), 'UNSAFE_PLAN': str(unsafe).lower(),
                     'UNSAFE_BACKUP': str(unsafe_backup).lower(), 'MFA_UPDATE': str(mfa_update).lower(),
                     'SMS': sms, 'RESTORED': str(root / 'restored'), 'UPGRADE': str(upgrade).lower(),
                     'FAIL_MFA_BOOTSTRAP': str(fail_bootstrap).lower(), 'E2E': e2e,
                     'DEV_E2E_ADMIN_SIGN_IN': sign_in},
                capture_output=True, text=True)
            return result, [json.loads(line) for line in log.read_text().splitlines()]

    def test_role_recovery_precedes_cognito_and_full_apply(self):
        result, calls = self.run_deploy()
        self.assertEqual(result.returncode, 0, result.stderr)
        applies = [i for i, call in enumerate(calls) if call[0] == 'terraform' and 'apply' in call]
        configuration = next(i for i, call in enumerate(calls) if call[0] == 'python3' and call[-2:] == ['--environment', 'dev'])
        self.assertEqual(len(applies), 2)
        self.assertLess(applies[0], configuration)
        self.assertLess(configuration, applies[1])
        self.assertTrue(calls[applies[0]][-1].endswith('sms-recovery'))
        self.assertIn('--check-only', calls[-1])
        self.assert_waits_for_state_lock(calls)

    def test_steady_dev_only_runs_one_full_plan_and_still_verifies_mfa(self):
        result, calls = self.run_deploy(mfa_update=False, sms='no-op')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([c[2] for c in calls if c[0] == 'terraform'], ['plan', 'show', 'apply'])
        self.assertFalse(any('sms-recovery' in ' '.join(c) or c[-2:] == ['--environment', 'dev'] for c in calls))
        self.assertTrue(any('--check-plan' in c for c in calls))
        self.assertIn('--check-only', calls[-1])

    def test_missing_sms_discards_original_plan_and_replans_after_restore(self):
        result, calls = self.run_deploy(mfa_update=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([c[2] for c in calls if c[0] == 'terraform'],
                         ['plan', 'show', 'plan', 'show', 'apply', 'plan', 'show', 'apply'])
        self.assertEqual(sum(c[-1].endswith('summarize_plan.py') for c in calls), 1)
        self.assertIn('--check-only', calls[-1])

    def test_sms_drift_and_persistent_create_block_full_apply(self):
        for sms in ('update', 'persistent'):
            result, calls = self.run_deploy(mfa_update=False, sms=sms)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(any('apply' in c and c[-1].endswith('/plan') for c in calls))

    def test_tier_upgrade_checks_sms_but_skips_noop_targeted_apply(self):
        result, calls = self.run_deploy(upgrade=True, sms='no-op')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(any('--inspect-mfa' in c for c in calls))
        self.assertEqual([c[2] for c in calls if c[0] == 'terraform'],
                         ['plan', 'show', 'plan', 'show', 'apply', 'plan', 'show', 'apply'])
        self.assertTrue(any('-var=enable_passkeys=false' in c for c in calls))

    def test_unsafe_recovery_plan_stops_before_any_apply_or_cognito_update(self):
        result, calls = self.run_deploy(unsafe=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any('apply' in call for call in calls))
        self.assertFalse(any(call[-2:] == ['--environment', 'dev'] for call in calls))

    def test_production_does_not_run_dev_sms_recovery(self):
        result, calls = self.run_deploy(environment='prd')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(any('sms-recovery' in ' '.join(call) for call in calls))
        self.assertEqual(sum(call[0] == 'terraform' and 'apply' in call for call in calls), 1)
        bootstrap = next(i for i, call in enumerate(calls) if '--require-production-mfa' in call)
        inspect = next(i for i, call in enumerate(calls) if '--inspect-tier' in call)
        self.assertLess(bootstrap, inspect)
        self.assert_waits_for_state_lock(calls)

    def test_backup_replacement_stops_before_production_apply(self):
        result, calls = self.run_deploy(environment='prd', unsafe_backup=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Backup deletion/replacement/state removal forbidden', result.stderr)
        event = json.loads(result.stderr.splitlines()[-1])
        self.assertEqual((event['phase'], event['status']), ('final-backup-check', 'failed'))
        self.assertFalse(any(call[0] == 'terraform' and 'apply' in call for call in calls))

    def test_every_dev_apply_stage_runs_the_e2e_credential_guard(self):
        result, calls = self.run_deploy(upgrade=True, e2e='safe')
        self.assertEqual(result.returncode, 0, result.stderr)
        guards = [call for call in calls if call[0] == 'python3' and 'guard-plan' in call]
        self.assertEqual([call[-1] for call in guards], ['targeted', 'normal', 'normal'])
        applies = [i for i, call in enumerate(calls) if call[0] == 'terraform' and 'apply' in call]
        guard_indexes = [i for i, call in enumerate(calls) if call in guards]
        self.assertEqual(len(applies), len(guard_indexes))
        for guard, apply in zip(guard_indexes, applies):
            self.assertLess(guard, apply)

    def test_old_generation_rewrite_stops_every_stage_before_apply(self):
        for upgrade in (False, True):
            result, calls = self.run_deploy(upgrade=upgrade, mfa_update=False, sms='no-op', e2e='ssm-rewrite')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('must not write or recreate the E2E password parameter', result.stderr)
            self.assertNotIn('fixture-', result.stdout + result.stderr)
            self.assertFalse(any(call[0] == 'terraform' and 'apply' in call for call in calls))

    def test_reviewed_re_enable_passes_every_stage_and_unapproved_stops_before_apply(self):
        for upgrade in (False, True):
            result, calls = self.run_deploy(upgrade=upgrade, mfa_update=False, sms='no-op',
                                            e2e='reenable-approved', sign_in='enabled')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(any(call[0] == 'terraform' and 'apply' in call for call in calls))
            result, calls = self.run_deploy(upgrade=upgrade, mfa_update=False, sms='no-op',
                                            e2e='reenable-unapproved', sign_in='enabled')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('needs a new reviewed sign-in approval', result.stderr)
            self.assertNotIn('fixture-', result.stdout + result.stderr)
            self.assertFalse(any(call[0] == 'terraform' and 'apply' in call for call in calls))
            # Any other change in the re-enable plan (e.g. a deferred Lambda update) stops it too.
            result, calls = self.run_deploy(upgrade=upgrade, mfa_update=False, sms='no-op',
                                            e2e='reenable-with-extra', sign_in='enabled')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("only change besides its approval", result.stderr)
            self.assertNotIn('fixture-', result.stdout + result.stderr)
            self.assertFalse(any(call[0] == 'terraform' and 'apply' in call for call in calls))

    def test_enabled_steady_state_applies_and_mode_mismatch_stops(self):
        result, calls = self.run_deploy(mfa_update=False, sms='no-op', e2e='stay-enabled', sign_in='enabled')
        self.assertEqual(result.returncode, 0, result.stderr)
        for e2e, sign_in in (('stay-enabled', 'disabled'), ('safe', 'enabled'), ('reenable-approved', 'disabled')):
            result, calls = self.run_deploy(mfa_update=False, sms='no-op', e2e=e2e, sign_in=sign_in)
            self.assertNotEqual(result.returncode, 0, (e2e, sign_in))
            self.assertIn('differs from the intended state', result.stderr)
            self.assertFalse(any(call[0] == 'terraform' and 'apply' in call for call in calls))

    def test_dev_refuses_the_terraform_wrapper_before_any_terraform_call(self):
        result, calls = self.run_deploy(tf_wrapper=True, e2e='safe')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("terraform-wrapper: 'false'", result.stderr)
        self.assertEqual(calls, [])

    def test_production_does_not_run_the_dev_e2e_guard(self):
        result, calls = self.run_deploy(environment='prd', e2e='safe')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(any('guard-plan' in call for call in calls))

    def test_production_bootstrap_failure_stops_before_terraform_and_passkeys(self):
        result, calls = self.run_deploy(environment='prd', fail_bootstrap=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(len(calls), 1)
        self.assertIn('--require-production-mfa', calls[0])


if __name__ == '__main__':
    unittest.main()
