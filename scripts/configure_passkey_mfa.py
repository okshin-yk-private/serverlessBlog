"""Bootstrap/verify WebAuthn MFA configuration around Terraform apply.

AWS provider 6.x does not yet model FactorConfiguration. This explicitly scoped
operation is outside Terraform's plan; do not use update-user-pool (partial
updates can reset unrelated settings). No credentials or user data are printed.
"""
import argparse
import json
import re
import subprocess
import sys
import time

RP_IDS = {'dev': 'dev.boneofmyfallacy.net', 'prd': 'boneofmyfallacy.net'}
FACTOR = 'MULTI_FACTOR_WITH_USER_VERIFICATION'
MFA_CONFIG_FIELDS = {'MfaConfiguration', 'SoftwareTokenMfaConfiguration', 'SmsMfaConfiguration', 'EmailMfaConfiguration', 'WebAuthnConfiguration'}


class AwsCliError(RuntimeError):
    def __init__(self, service, operation, returncode, error_code):
        self.error_code = error_code
        reason = error_code or 'Check AWS CLI version, session and permissions'
        super().__init__(f'AWS CLI {service} {operation} failed (exit {returncode}): {reason}.')


def aws(service, operation, payload):
    try:
        result = subprocess.run(
            ['aws', service, operation, '--cli-input-json', json.dumps(payload), '--output', 'json', '--no-cli-pager', '--no-paginate'],
            check=True, capture_output=True, text=True,
        )
    except subprocess.CalledProcessError as exc:
        # Surface the AWS error code, never raw stderr or the JSON request.
        match = re.search(r'An error occurred \(([A-Za-z][A-Za-z0-9]{0,127})\) when calling ', exc.stderr or '')
        raise AwsCliError(service, operation, exc.returncode, match.group(1) if match else None) from None
    return json.loads(result.stdout) if result.stdout.strip() else {}


def verify_admin_totp(pool):
    """Check every enabled admin before changing the pool-wide MFA policy."""
    next_token, seen_tokens, seen_users = None, set(), set()
    checked = 0
    while True:
        request = {'UserPoolId': pool, 'GroupName': 'admin', 'Limit': 60}
        if next_token:
            request['NextToken'] = next_token
        page = aws('cognito-idp', 'list-users-in-group', request)
        for member in page.get('Users', []):
            username = member.get('Username')
            if not username or username in seen_users:
                raise RuntimeError('Invalid or repeated admin membership; refusing MFA policy change.')
            seen_users.add(username)
            user = aws('cognito-idp', 'admin-get-user', {'UserPoolId': pool, 'Username': username})
            if user.get('Enabled') is False:
                continue
            if user.get('Enabled') is not True or user.get('UserStatus') != 'CONFIRMED' or 'SOFTWARE_TOKEN_MFA' not in user.get('UserMFASettingList', []) or user.get('PreferredMfaSetting') != 'SOFTWARE_TOKEN_MFA':
                raise RuntimeError('Every enabled admin must be CONFIRMED with TOTP enabled and preferred before requiring production MFA. Complete Security setup and verify a fresh TOTP login.')
            checked += 1
        next_token = page.get('NextToken')
        if not next_token:
            break
        if next_token in seen_tokens:
            raise RuntimeError('Repeated admin pagination token; refusing MFA policy change.')
        seen_tokens.add(next_token)
    if not checked:
        raise RuntimeError('At least one enabled admin with verified TOTP settings is required before production MFA bootstrap.')
    return checked


def require_production_mfa(environment, check_only=False):
    """Perform the approved one-time OPTIONAL -> ON transition before passkeys."""
    if environment != 'prd':
        raise RuntimeError('Initial required-MFA bootstrap is restricted to PRD.')
    pool = aws('ssm', 'get-parameter', {'Name': '/serverless-blog/prd/cognito/user-pool-id'})['Parameter']['Value']
    current = aws('cognito-idp', 'get-user-pool-mfa-config', {'UserPoolId': pool})
    if set(current) - MFA_CONFIG_FIELDS:
        raise RuntimeError('Unrecognized MFA fields; refusing to overwrite configuration.')
    if current.get('MfaConfiguration') not in ('ON', 'OPTIONAL') or current.get('SoftwareTokenMfaConfiguration', {}).get('Enabled') is not True:
        raise RuntimeError('Production bootstrap requires existing OPTIONAL/ON MFA and enabled TOTP recovery.')
    if current['MfaConfiguration'] == 'ON':
        return {'mfa_required': True, 'needs_update': False}
    if current.get('WebAuthnConfiguration', {}).get('RelyingPartyId') not in (None, RP_IDS['prd']):
        raise RuntimeError('Existing RP ID differs; refusing production MFA bootstrap.')
    sms_role = current.get('SmsMfaConfiguration', {}).get('SmsConfiguration', {}).get('SnsCallerArn')
    if sms_role:
        role = aws('iam', 'get-role', {'RoleName': sms_role.rsplit('/', 1)[-1]})['Role']
        if role.get('Arn') != sms_role:
            raise RuntimeError('Production SMS role does not match the existing pool configuration.')
    checked = verify_admin_totp(pool)
    if check_only:
        return {'mfa_required': False, 'needs_update': True, 'checked_admins': checked}
    # Detect settings changed while checking users instead of overwriting them.
    if aws('cognito-idp', 'get-user-pool-mfa-config', {'UserPoolId': pool}) != current:
        raise RuntimeError('MFA settings changed during readiness checks; refusing to overwrite them.')
    expected = {**current, 'MfaConfiguration': 'ON'}
    aws('cognito-idp', 'set-user-pool-mfa-config', {**expected, 'UserPoolId': pool})
    if aws('cognito-idp', 'get-user-pool-mfa-config', {'UserPoolId': pool}) != expected:
        raise RuntimeError('Production required-MFA readback did not match; stopping before passkey activation.')
    return {'mfa_required': True, 'needs_update': False, 'checked_admins': checked}


def configure(environment, check_only=False, *, inspect_only=False):
    if environment not in RP_IDS:
        raise ValueError('Unknown environment')
    pool = aws('ssm', 'get-parameter', {'Name': f'/serverless-blog/{environment}/cognito/user-pool-id'})['Parameter']['Value']
    current = aws('cognito-idp', 'get-user-pool-mfa-config', {'UserPoolId': pool})
    if environment == 'prd' and current.get('MfaConfiguration') != 'ON':
        raise RuntimeError('Production MFA must be required first. Run the production required-MFA bootstrap before passkey activation.')
    if current.get('MfaConfiguration') not in ('ON', 'OPTIONAL') or not current.get('SoftwareTokenMfaConfiguration', {}).get('Enabled'):
        raise RuntimeError('TOTP recovery must remain enabled.')
    webauthn = current.get('WebAuthnConfiguration', {})
    if webauthn.get('RelyingPartyId') not in (None, RP_IDS[environment]):
        raise RuntimeError('Existing RP ID differs; refusing to invalidate existing passkeys.')
    desired = {**webauthn, 'RelyingPartyId': RP_IDS[environment], 'UserVerification': 'required', 'FactorConfiguration': FACTOR}
    if not check_only:
        # Reject unknown fields instead of silently dropping future API settings.
        if set(current) - MFA_CONFIG_FIELDS:
            raise RuntimeError('Unrecognized MFA fields; refusing to overwrite configuration.')
        if inspect_only:
            # Use the same TOTP, RP ID and known-field checks as a real write.
            return {'needs_update': webauthn != desired}
        # The deployment restores the missing DEV SMS role before this call.
        # Preserve every existing MFA setting and require exact full readback.
        for attempt in range(6):
            try:
                aws('cognito-idp', 'set-user-pool-mfa-config', {**current, 'UserPoolId': pool, 'WebAuthnConfiguration': desired})
                break
            except AwsCliError as exc:
                # Newly recreated IAM roles/policies can take time to propagate.
                # Only retry the two SMS dependency errors in DEV, at most 31s.
                if environment != 'dev' or exc.error_code not in ('InvalidSmsRoleTrustRelationshipException', 'InvalidSmsRoleAccessPolicyException') or attempt == 5:
                    raise
                print(f'Waiting for DEV SMS role propagation ({attempt + 1}/5).', file=sys.stderr)
                time.sleep(2 ** attempt)
        actual = aws('cognito-idp', 'get-user-pool-mfa-config', {'UserPoolId': pool})
    else:
        actual = current
    expected = {**current, 'WebAuthnConfiguration': desired}
    if actual != expected:
        raise RuntimeError('WebAuthn MFA readback did not match the required configuration.')
    return {'passkeys_enabled': True, 'mfa_required': actual['MfaConfiguration'] == 'ON'}


MFA_FIELDS = ('email_mfa_configuration', 'mfa_configuration', 'sms_authentication_message',
              'sms_configuration', 'software_token_mfa_configuration', 'web_authn_configuration')


def has_unknown(value):
    if isinstance(value, dict): return any(has_unknown(v) for v in value.values())
    if isinstance(value, list): return any(has_unknown(v) for v in value)
    return value is True


def check_plan(plan):
    pool_changes = [c for c in plan.get('resource_changes', []) if c.get('address') == 'module.auth.aws_cognito_user_pool.main']
    if len(pool_changes) != 1:
        raise RuntimeError('Expected exactly one existing auth User Pool in the full plan.')
    change = pool_changes[0]['change']
    if set(change.get('actions', [])) - {'no-op', 'update'}:
        raise RuntimeError('Creating/replacing/deleting the User Pool requires a separate migration.')
    before, after = change.get('before') or {}, change.get('after') or {}
    unknown = change.get('after_unknown') or {}
    if any(before.get(field) != after.get(field) or has_unknown(unknown.get(field)) for field in MFA_FIELDS):
        raise RuntimeError('Terraform would overwrite MFA configuration without FactorConfiguration; refusing apply.')


def check_sms_recovery_plan(plan, *, targeted=True):
    """Require both IAM resources, and allow creation only via a targeted apply."""
    expected = {'aws_iam_role.legacy_cognito_sms', 'aws_iam_role_policy.legacy_cognito_sms'}
    if plan.get('errored') or (not targeted and plan.get('complete') is False):
        raise RuntimeError('Cannot determine SMS prerequisites from an errored or incomplete plan.')
    seen = set()
    needs_recovery = False
    for resource in plan.get('resource_changes', []):
        address = resource.get('address')
        if not targeted and address not in expected:
            continue
        change = resource['change']
        actions = change.get('actions', [])
        if address not in expected and resource.get('mode') == 'data' and actions in (['read'], ['no-op']):
            continue
        if (address not in expected or address in seen or resource.get('mode') != 'managed'
                or actions not in (['create'], ['no-op']) or 'importing' in change
                or 'previous_address' in resource or 'deposed' in resource):
            raise RuntimeError('SMS recovery may only create the two missing DEV IAM resources; refusing apply.')
        seen.add(address)
        if actions == ['create']:
            needs_recovery = True
    if seen != expected:
        raise RuntimeError('Expected both DEV SMS recovery IAM resources in the plan.')
    return needs_recovery


def inspect_tier(environment):
    pool = aws('ssm', 'get-parameter', {'Name': f'/serverless-blog/{environment}/cognito/user-pool-id'})['Parameter']['Value']
    current = aws('cognito-idp', 'describe-user-pool', {'UserPoolId': pool})['UserPool']
    if environment == 'prd' and current.get('MfaConfiguration') != 'ON':
        raise RuntimeError('Production MFA must already be ON. Run the production required-MFA bootstrap before passkey activation.')
    needs_upgrade = current.get('UserPoolTier', 'LITE') == 'LITE'
    if needs_upgrade and 'WEB_AUTHN' in current.get('Policies', {}).get('SignInPolicy', {}).get('AllowedFirstAuthFactors', []):
        raise RuntimeError('Unexpected existing WebAuthn policy; refusing bootstrap.')
    return needs_upgrade


def check_sign_in(environment):
    pool = aws('ssm', 'get-parameter', {'Name': f'/serverless-blog/{environment}/cognito/user-pool-id'})['Parameter']['Value']
    client = aws('ssm', 'get-parameter', {'Name': f'/serverless-blog/{environment}/cognito/user-pool-client-id'})['Parameter']['Value']
    config = aws('cognito-idp', 'describe-user-pool', {'UserPoolId': pool})['UserPool']
    flows = aws('cognito-idp', 'describe-user-pool-client', {'UserPoolId': pool, 'ClientId': client})['UserPoolClient']
    if config.get('UserPoolTier') not in ('ESSENTIALS', 'PLUS') or not {'PASSWORD', 'WEB_AUTHN'}.issubset(config.get('Policies', {}).get('SignInPolicy', {}).get('AllowedFirstAuthFactors', [])) or 'ALLOW_USER_AUTH' not in flows.get('ExplicitAuthFlows', []):
        raise RuntimeError('Passkey pool/client sign-in prerequisites are incomplete.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--environment', required=True, choices=RP_IDS)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--check-only', action='store_true')
    modes.add_argument('--inspect-tier', action='store_true')
    modes.add_argument('--inspect-mfa', action='store_true')
    modes.add_argument('--check-plan', action='store_true')
    modes.add_argument('--check-sms-recovery-plan', action='store_true')
    modes.add_argument('--require-production-mfa', action='store_true')
    modes.add_argument('--check-production-mfa-readiness', action='store_true')
    args = parser.parse_args()
    try:
        if args.require_production_mfa or args.check_production_mfa_readiness:
            print(json.dumps(require_production_mfa(args.environment, args.check_production_mfa_readiness)))
        elif args.check_sms_recovery_plan:
            if args.environment != 'dev':
                raise RuntimeError('Legacy SMS role recovery is configured for DEV only.')
            print('recover' if check_sms_recovery_plan(json.load(sys.stdin)) else 'ready')
        elif args.check_plan:
            plan = json.load(sys.stdin)
            check_plan(plan)
            recover = args.environment == 'dev' and check_sms_recovery_plan(plan, targeted=False)
            print('recover' if recover else 'ready')
        elif args.inspect_mfa:
            print('true' if configure(args.environment, inspect_only=True)['needs_update'] else 'false')
        elif args.inspect_tier:
            print('true' if inspect_tier(args.environment) else 'false')
        else:
            result = configure(args.environment, args.check_only)
            if args.check_only:
                check_sign_in(args.environment)
            print(json.dumps(result))
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from None
