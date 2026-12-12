"""Behavioral tests for unattended production promotion (no network)."""
import copy
import json
import os
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts' / 'ci'))
import weekly_release as release

NOW = datetime(2026, 9, 19, 0, 0, tzinfo=timezone.utc)
REPO = 'owner/repo'


def success(name):
    return {'name': name, 'status': 'completed', 'conclusion': 'success'}


class API:
    def __init__(self):
        self.writes = []
        self.refs = {'develop': 'source', 'main': 'base'}
        self.trees = {'source': 'source-tree', 'base': 'base-tree', 'candidate': 'source-tree', 'merged': 'source-tree'}
        self.policy = {
            'required_status_checks': {'strict': True, 'checks': [{'context': name, 'app_id': 15368} for name in release.WORKFLOWS.values()]},
            'enforce_admins': {'enabled': True}, 'required_pull_request_reviews': {},
            'allow_force_pushes': {'enabled': False}, 'allow_deletions': {'enabled': False},
        }
        self.dev = {'id': 10, 'head_sha': 'source', 'head_branch': 'develop', 'event': 'push', 'html_url': 'https://example.test/dev', **success('Deploy')}
        self.jobs = [success(name) for name in ('Deploy Infrastructure (DEV)', 'Deploy Admin (DEV)', 'Deploy Astro SSG (DEV)')]
        self.jobs += [{**success('Post-Deploy E2E Tests (DEV)'), 'steps': [success('Run Post-Deploy E2E Tests (Public)'), success('Run Post-Deploy E2E Tests (Admin)')]}]
        self.pr = None
        self.runs = {}
        self.checks = []
        self.files = []
        self.existing = []
        self.change_tree_on_merge = False
        self.tag_lock = threading.Lock()
        self.tags = {}
        self.schedules = []
        self.schedule_jobs = []
        self.environment = {'name': 'weekly-release-fallback', 'id': 7, 'protection_rules': [
            {'type': 'required_reviewers', 'reviewers': [{'type': 'User', 'reviewer': {'id': 8}}]}]}
        self.approvals = [{'state': 'approved', 'environments': [{'id': 7, 'name': 'weekly-release-fallback'}],
                           'user': {'id': 8, 'type': 'User'}}]
        self.created_at = (NOW + timedelta(hours=1)).isoformat()

    def __call__(self, path, method='GET', body=None):
        if method != 'GET':
            self.writes.append((path, method, copy.deepcopy(body)))
        if path.startswith('/git/matching-refs/tags/'):
            return [{'ref': name} for name in self.tags]
        if path == '/environments/weekly-release-fallback':
            return copy.deepcopy(self.environment)
        if path == '/actions/runs/123':
            return {'created_at': self.created_at}
        if path == '/actions/runs/123/approvals':
            return copy.deepcopy(self.approvals)
        if path == '/git/refs' and body['ref'].startswith('refs/tags/'):
            with self.tag_lock:
                if body['ref'] in self.tags:
                    raise release.Blocked('reference already exists')
                self.tags[body['ref']] = body['sha']
                return {'ref': body['ref'], 'object': {'sha': body['sha']}}
        if path == '/branches/main/protection':
            return copy.deepcopy(self.policy)
        if path.startswith('/git/ref/heads/'):
            return {'object': {'sha': self.refs[path.removeprefix('/git/ref/heads/')]}}
        if path.startswith('/git/commits/'):
            return {'tree': {'sha': self.trees[path.removeprefix('/git/commits/')]}}
        if path.startswith('/compare/'):
            status = 'diverged' if path == '/compare/base...source' else 'ahead'
            return {'status': status, 'files': self.files}
        if path == '/git/refs':
            self.branch = body['ref'].removeprefix('refs/heads/')
            self.refs[self.branch] = body['sha']
            return {}
        if path == '/merges':
            self.refs[body['base']] = 'candidate'
            if self.change_tree_on_merge:
                self.trees['candidate'] = 'unexpected-tree'
            return {'sha': 'candidate'}
        if path == '/pulls' and method == 'POST':
            self.pr = {'number': 42, 'state': 'open', 'draft': False, 'base': {'ref': 'main', 'sha': 'base', 'repo': {'full_name': REPO}},
                       'head': {'ref': self.branch, 'sha': self.refs[self.branch], 'repo': {'full_name': REPO}},
                       'auto_merge': None, 'labels': [], 'mergeable': True, 'mergeable_state': 'clean', 'html_url': 'https://example.test/pr/42'}
            for index, (workflow, name) in enumerate(release.WORKFLOWS.items()):
                self.runs[workflow] = [{'id': 20 + index, 'head_sha': self.refs[self.branch], 'head_branch': self.branch,
                                       'pull_requests': [{'number': 42}], 'check_suite_id': 100 + index, **success(workflow)}]
                self.checks.append({'check_suite': {'id': 100 + index}, 'app': {'id': 15368}, **success(name)})
            return copy.deepcopy(self.pr)
        if path == '/pulls/42':
            return copy.deepcopy(self.pr)
        if path == '/pulls/42/merge':
            self.refs['main'] = 'merged'
            return {'merged': True, 'sha': 'merged'}
        raise AssertionError((path, method, body))

    def pages(self, path, key=None):
        if path == '/actions/runs/9/attempts/1/jobs':
            return self.schedule_jobs
        if path.startswith('/actions/workflows/weekly-production-release.yml/runs?'):
            return copy.deepcopy(self.schedules)
        if path.startswith('/actions/workflows/deploy.yml/runs'):
            return [copy.deepcopy(self.dev)]
        if path == '/actions/runs/10/jobs?filter=latest':
            return copy.deepcopy(self.jobs)
        if path == '/pulls?state=open&base=main':
            return copy.deepcopy(self.existing)
        if path.startswith('/commits/'):
            return copy.deepcopy(self.checks)
        if path.startswith('/actions/workflows/'):
            workflow = path.split('/')[3]
            return copy.deepcopy(self.runs[workflow])
        raise AssertionError(path)


class ReleaseTests(unittest.TestCase):
    def test_dispatch_gate_rechecks_snapshot_schedule_and_approval(self):
        now = NOW + timedelta(hours=1, minutes=15)
        queued = {'id': 9, 'event': 'schedule', 'head_branch': 'develop', 'run_attempt': 1, 'status': 'queued'}
        scenarios = {
            'delayed': (lambda api: None, 1),
            'queued': (lambda api: api.schedules.append(queued), 1),
            'no longer pending': (lambda api: api.schedules.append({**queued, 'status': 'completed'}), 0),
            'ambiguous running': (lambda api: api.schedules.append({**queued, 'status': 'in_progress'}), 0),
            'missing protection': (lambda api: api.environment.update(protection_rules=[]), 0),
            'no approval': (lambda api: api.approvals.clear(), 0),
            'wrong environment': (lambda api: api.approvals[0]['environments'][0].update(id=9), 0),
            'wrong reviewer': (lambda api: api.approvals[0]['user'].update(id=999), 0),
            'bot reviewer': (lambda api: api.approvals[0]['user'].update(type='Bot'), 0),
            'develop moved': (lambda api: api.refs.update(develop='candidate'), 0),
            'main moved': (lambda api: (api.refs.update(main='other'), api.trees.update(other='base-tree')), 0),
            'approved tree changed': (lambda api: api.trees.update(source='other-tree'), 0),
            'no remaining diff': (lambda api: api.trees.update(base='source-tree'), 0),
        }
        for scenario, (mutate, merges) in scenarios.items():
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as directory:
                api = API()
                event = Path(directory) / 'event.json'
                event.write_text(json.dumps({'inputs': {'operation': 'fallback'}}))
                output = Path(directory) / 'output'
                env = {'GITHUB_REPOSITORY': REPO, 'GH_TOKEN': 'test', 'GITHUB_EVENT_PATH': str(event),
                       'GITHUB_EVENT_NAME': 'workflow_dispatch', 'WEEKLY_RELEASE_MODE': 'enabled',
                       'GITHUB_REF': 'refs/heads/develop', 'GITHUB_RUN_ATTEMPT': '1', 'GITHUB_RUN_ID': '123',
                       'GITHUB_OUTPUT': str(output), 'GITHUB_STEP_SUMMARY': str(Path(directory) / 'summary')}
                with patch.dict(os.environ, env), patch.object(release, 'GitHub', return_value=api), \
                        patch.object(release, 'datetime', wraps=datetime) as clock:
                    clock.now.return_value = now
                    release.main('inspect')
                    outputs = dict(line.split('=', 1) for line in output.read_text().splitlines())
                    self.assertEqual(outputs['route'], 'fallback')
                    os.environ['RELEASE_PROPOSAL'] = outputs['proposal']
                    mutate(api)
                    if merges or scenario == 'no remaining diff':
                        release.main('authorize')
                        release.main('release')
                    else:
                        with self.assertRaises(release.Blocked):
                            release.main('authorize')
                            release.main('release')
                self.assertEqual(sum(w[0] == '/pulls/42/merge' for w in api.writes), merges)
                if not merges:
                    self.assertEqual(api.writes, [])

    def test_unprotected_preflight_and_no_difference(self):
        now = NOW + timedelta(hours=1)
        api = API()
        api.environment['protection_rules'] = []
        with self.assertRaises(release.Blocked):
            release.fallback_proposal(api, '123', now)
        api.trees['base'] = api.trees['source']
        self.assertIsNone(release.fallback_proposal(api, '123', now))
        self.assertIsNone(release.prepare(api, REPO, '123', lambda: now))
        self.assertEqual(api.writes, [])

    def test_trigger_permissions_are_fail_closed(self):
        env = {'WEEKLY_RELEASE_MODE': 'enabled', 'GITHUB_RUN_ATTEMPT': '1',
               'GITHUB_REF': 'refs/heads/develop', 'GITHUB_EVENT_NAME': 'workflow_dispatch'}
        event = {'inputs': {'operation': 'fallback'}}
        with patch.dict(os.environ, env):
            self.assertEqual(release.requested_route(event), 'fallback')
            for change in ({'GITHUB_RUN_ATTEMPT': '2'}, {'WEEKLY_RELEASE_MODE': 'dry-run'},
                           {'GITHUB_REF': 'refs/heads/main'}, {'GITHUB_EVENT_NAME': 'push'}):
                with patch.dict(os.environ, change):
                    self.assertEqual(release.requested_route(event), 'diagnostic')
            with patch.dict(os.environ, {'GITHUB_EVENT_NAME': 'schedule'}):
                self.assertEqual(release.requested_route({'schedule': '0 0 * * 6'}), 'schedule')
                self.assertEqual(release.requested_route({'schedule': 'unexpected'}), 'diagnostic')

    def test_schedule_observation_fails_closed(self):
        api = API()
        api.schedules = [{'id': 9, 'event': 'schedule', 'head_branch': 'develop', 'run_attempt': 1,
                          'status': 'in_progress'}]
        job = {'name': 'release', 'status': 'queued', 'started_at': None, 'conclusion': None}
        api.schedule_jobs = [job]
        release.scheduled_writer_not_started(api, '2026-09-19')
        for changes in ({'status': 'in_progress'}, {'status': 'completed'}, {'started_at': NOW.isoformat()}):
            api.schedule_jobs = [{**job, **changes}]
            with self.assertRaises(release.Blocked):
                release.scheduled_writer_not_started(api, '2026-09-19')
        api.schedules[0]['run_attempt'] = 2
        with self.assertRaises(release.Blocked):
            release.scheduled_writer_not_started(api, '2026-09-19')

    def test_slot_boundaries_and_expiry(self):
        api = API()
        for minute, accepted in [(59, False), (60, True), (179, True), (180, False)]:
            now = NOW + timedelta(minutes=minute, seconds=59 if minute in (59, 179) else 0)
            with self.subTest(minute=minute):
                if accepted:
                    self.assertEqual(release.run_date(api, '123', now, True), '2026-09-19')
                else:
                    with self.assertRaises(release.Blocked):
                        release.run_date(api, '123', now, True)
        with self.assertRaises(release.Blocked):
            release.run_date(api, '123', NOW + timedelta(days=7, hours=1), True)
        api.created_at = NOW.isoformat()
        with self.assertRaises(release.Blocked):
            release.run_date(api, '123', NOW + timedelta(hours=1), True)
        times = iter([NOW + timedelta(hours=2, minutes=59), NOW + timedelta(hours=3)])
        with self.assertRaises(release.Blocked):
            release.prepare(api, REPO, '123', lambda: next(times))
        self.assertEqual(api.writes, [])

    def test_merge_at_noon_is_denied(self):
        api = API()
        now = [NOW + timedelta(hours=2, minutes=59)]
        ready = release.ready
        def checks(*args):
            ready(*args)
            now[0] = NOW + timedelta(hours=3)
        with patch.object(release, 'ready', side_effect=checks), self.assertRaises(release.Blocked):
            release.run_release(api, REPO, '123', now_fn=lambda: now[0])
        self.assertFalse(any(w[0] == '/pulls/42/merge' for w in api.writes))

    def test_claim_survives_failure_and_new_develop_commits(self):
        now = NOW + timedelta(hours=1)
        for failure in (False, True):
            for fallback_first in (False, True):
                with self.subTest(failure=failure, fallback_first=fallback_first):
                    api = API()
                    proposal = release.fallback_proposal(api, '123', now) if fallback_first else None
                    api.change_tree_on_merge = failure
                    if failure:
                        with self.assertRaises(release.Blocked):
                            release.run_release(api, REPO, '123', lambda: now, proposal=proposal)
                    else:
                        release.run_release(api, REPO, '123', lambda: now, proposal=proposal)
                    api.refs['develop'] = api.dev['head_sha'] = 'new'
                    api.trees['new'] = 'new-tree'
                    proposal = None if fallback_first else release.fallback_proposal(api, '123', now)
                    writes_before = len(api.writes)
                    with self.assertRaises(release.Blocked):
                        release.run_release(api, REPO, '123', lambda: now, proposal=proposal)
                    self.assertFalse(any(w[0] in ('/pulls', '/merges', '/pulls/42/merge')
                                         for w in api.writes[writes_before:]))
                    self.assertEqual(len(api.tags), 1)

    def test_concurrent_scheduled_and_fallback_controllers_merge_once(self):
        now = NOW + timedelta(hours=1, minutes=15)
        api = API()
        proposal = release.fallback_proposal(api, '123', now)
        release.verify_approval(api, proposal, '123')
        barrier = threading.Barrier(2)
        claim = release.claim_slot

        def compete(api, date, source):
            barrier.wait(timeout=10)
            claim(api, date, source)

        with patch.object(release, 'claim_slot', side_effect=compete), ThreadPoolExecutor(max_workers=2) as pool:
            fallback = pool.submit(release.run_release, api, REPO, '123', lambda: now, proposal=proposal)
            scheduled = pool.submit(release.run_release, api, REPO, '124', lambda: now)
            errors = [fallback.exception(), scheduled.exception()]
        self.assertEqual(errors.count(None), 1)
        self.assertEqual(sum(isinstance(error, release.Blocked) for error in errors), 1)
        self.assertEqual(len(api.tags), 1)
        self.assertEqual(sum(w[0] == '/pulls' for w in api.writes), 1)
        self.assertEqual(sum(w[0] == '/pulls/42/merge' for w in api.writes), 1)

    def test_simultaneous_claim_uses_create_only_git_ref(self):
        # Isolated bare repository stands in for GitHub's create-ref endpoint.
        with tempfile.TemporaryDirectory() as directory:
            git = ['git', '--git-dir', directory]
            subprocess.run(['git', 'init', '--bare', '--quiet', directory], check=True)
            sha = subprocess.check_output([*git, 'hash-object', '-w', '--stdin'], input=b'slot').decode().strip()
            barrier = threading.Barrier(2)
            def api(path, method='GET', body=None):
                if method == 'GET':
                    return [{'ref': 'refs/tags/' + name} for name in
                            subprocess.check_output([*git, 'tag', '--list']).decode().splitlines()]
                self.assertEqual((path, method), ('/git/refs', 'POST'))
                barrier.wait(timeout=10)
                result = subprocess.run([*git, 'update-ref', body['ref'], sha, '0' * len(sha)], capture_output=True)
                if result.returncode:
                    raise release.Blocked('slot creation refused')
                return {'ref': body['ref'], 'object': {'sha': sha}}
            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(release.claim_slot, api, '2026-09-19', sha) for _ in range(2)]
            errors = [f.exception() for f in futures]
            self.assertEqual(errors.count(None), 1)
            self.assertEqual(sum(isinstance(e, release.Blocked) for e in errors), 1)
            tags = subprocess.check_output([*git, 'tag', '--list']).decode().splitlines()
            self.assertEqual(tags, ['weekly-release-slot/2026-09-19'])

    def test_window_is_jst_saturday_morning(self):
        release.release_window(NOW)
        release.release_window(NOW + timedelta(hours=2, minutes=59))
        for date in (NOW - timedelta(seconds=1), NOW + timedelta(hours=3), NOW + timedelta(days=1)):
            with self.subTest(date=date), self.assertRaises(release.Blocked):
                release.release_window(date)

    def test_complete_release_uses_exact_sha_and_merge_commit(self):
        api = API()
        release.run_release(api, REPO, '123', now_fn=lambda: NOW, sleep_fn=lambda _: self.fail('unexpected wait'))
        self.assertEqual(api.writes[-1], ('/pulls/42/merge', 'PUT', {'sha': 'candidate', 'merge_method': 'merge'}))
        self.assertEqual(api.refs['develop'], 'source')
        self.assertIn(('/merges', 'POST', {'base': api.branch, 'head': 'base', 'commit_message': 'Merge main ancestry for weekly release 2026-09-19'}), api.writes)

    def test_no_difference_does_not_write(self):
        api = API()
        api.trees['base'] = 'source-tree'
        self.assertIsNone(release.prepare(api, REPO, '123', lambda: NOW))
        self.assertEqual(api.writes, [])

    def test_both_triggers_use_one_create_only_slot(self):
        api = API()
        release.prepare(api, REPO, '123', lambda: NOW)
        with self.assertRaises(release.Blocked):
            release.prepare(api, REPO, '124', lambda: NOW)
        self.assertEqual(len(api.tags), 1)
        self.assertEqual(len([w for w in api.writes if w[0] == '/pulls']), 1)

    def test_existing_main_pr_stops_before_branch_creation(self):
        api = API()
        api.existing = [{'number': 41}]
        with self.assertRaises(release.Blocked):
            release.prepare(api, REPO, '123', lambda: NOW)
        self.assertEqual(api.writes, [])

    def test_merge_that_changes_content_never_creates_pr(self):
        api = API()
        api.change_tree_on_merge = True
        with self.assertRaises(release.Blocked):
            release.prepare(api, REPO, '123', lambda: NOW)
        self.assertNotIn('/pulls', [write[0] for write in api.writes])

    def test_protection_is_fail_closed(self):
        for change in (
            lambda p: p['required_status_checks'].update(strict=False),
            lambda p: p['required_status_checks']['checks'][0].update(app_id=-1),
            lambda p: p['enforce_admins'].update(enabled=False),
            lambda p: p['allow_force_pushes'].update(enabled=True),
            lambda p: p['allow_deletions'].update(enabled=True),
            lambda p: p.update(required_pull_request_reviews=None),
            lambda p: p['required_pull_request_reviews'].update(bypass_pull_request_allowances={'apps': [{'id': 1}]}),
        ):
            api = API()
            change(api.policy)
            with self.subTest(policy=api.policy), self.assertRaises(release.Blocked):
                release.protected(api)

    def test_dev_e2e_step_skipped_is_not_success(self):
        api = API()
        api.jobs[-1]['steps'][-1]['conclusion'] = 'skipped'
        with self.assertRaises(release.Blocked):
            release.dev_evidence(api, 'source')

    def test_partial_manual_dev_is_not_full_source_evidence(self):
        api = API()
        api.dev["event"] = "workflow_dispatch"
        api.jobs[0]["conclusion"] = "skipped"
        with self.assertRaises(release.Blocked):
            release.dev_evidence(api, "source")
        api.jobs[0]["conclusion"] = "success"
        self.assertEqual(release.dev_evidence(api, "source")["sha"], "source")

    def test_dev_failed_or_running_not_accepted(self):
        for status, conclusion, exception in [('completed', 'failure', release.Blocked), ('in_progress', None, release.Pending)]:
            api = API()
            api.dev.update(status=status, conclusion=conclusion)
            with self.subTest(status=status), self.assertRaises(exception):
                release.dev_evidence(api, 'source')

    def test_dev_reuse_only_allows_administrative_changes(self):
        for file, accepted in [({'filename': 'docs/release.md'}, True),
                               ({'filename': '.github/workflows/dependabot-auto-merge.yml'}, True),
                               ({'filename': 'go-functions/go.mod'}, False),
                               ({'filename': '.github/actions/setup/action.yml'}, False),
                               ({'filename': '.github/workflows/deploy.yml'}, False),
                               ({'filename': 'tests/e2e/test.ts'}, False),
                               ({'filename': 'docs/a.md', 'previous_filename': 'package.json'}, False)]:
            api = API()
            api.dev['head_sha'] = 'earlier'
            api.files = [file]
            with self.subTest(file=file):
                if accepted:
                    self.assertEqual(release.dev_evidence(api, 'source')['sha'], 'earlier')
                else:
                    with self.assertRaises(release.Blocked):
                        release.dev_evidence(api, 'source')

    def test_latest_failed_run_overrides_old_success(self):
        api = API()
        state = release.prepare(api, REPO, '123', lambda: NOW)
        run = copy.deepcopy(api.runs['ci-secure.yml'][0])
        run.update(id=99, conclusion='failure')
        api.runs['ci-secure.yml'].append(run)
        with self.assertRaises(release.Blocked):
            release.ready(api, state, REPO)

    def test_wrong_sha_or_wrong_pr_run_not_used(self):
        for field, value in [('head_sha', 'other'), ('pull_requests', [{'number': 43}])]:
            api = API()
            state = release.prepare(api, REPO, '123', lambda: NOW)
            api.runs['ci-secure.yml'][0][field] = value
            with self.subTest(field=field), self.assertRaises(release.Pending):
                release.ready(api, state, REPO)

    def test_wrong_check_issuer_or_suite_is_rejected(self):
        for key, value in [('app', {'id': 666}), ('check_suite', {'id': 666})]:
            api = API()
            state = release.prepare(api, REPO, '123', lambda: NOW)
            api.checks[0][key] = value
            with self.subTest(key=key), self.assertRaises(release.Blocked):
                release.ready(api, state, REPO)

    def test_source_or_base_or_pr_changes_stop_merge(self):
        for mutate in (
            lambda api: api.refs.update(develop='moved'),
            lambda api: api.refs.update(main='moved'),
            lambda api: api.refs.update({api.branch: 'moved'}),
            lambda api: api.pr['head'].update(sha='moved'),
            lambda api: api.pr['base'].update(ref='develop'),
            lambda api: api.pr.update(draft=True),
            lambda api: api.pr.update(labels=[{'name': 'no-automerge'}]),
            lambda api: api.pr.update(auto_merge={'enabled': True}),
        ):
            api = API()
            state = release.prepare(api, REPO, '123', lambda: NOW)
            mutate(api)
            with self.subTest(mutate=mutate), self.assertRaises(release.Blocked):
                release.ready(api, state, REPO)
            self.assertNotIn('/pulls/42/merge', [write[0] for write in api.writes])

    def test_pending_deadline_never_merges(self):
        api = API()
        clock = [NOW]
        def wait(seconds):
            clock[0] += timedelta(minutes=46)
        with patch.object(release, 'ready', side_effect=release.Pending('waiting')):
            with self.assertRaises(release.Blocked):
                release.run_release(api, REPO, '123', now_fn=lambda: clock[0], sleep_fn=wait)
        self.assertNotIn('/pulls/42/merge', [write[0] for write in api.writes])

    def test_final_recheck_is_required(self):
        api = API()
        with patch.object(release, 'ready', side_effect=[None, release.Blocked('head changed')]):
            with self.assertRaises(release.Blocked):
                release.run_release(api, REPO, '123', now_fn=lambda: NOW)
        self.assertNotIn('/pulls/42/merge', [write[0] for write in api.writes])

    def test_manual_disabled_and_rerun_are_read_only(self):
        for event_name, mode, attempt in [('workflow_dispatch', 'enabled', '1'), ('schedule', 'dry-run', '1'), ('schedule', 'enabled', '2')]:
            with tempfile.TemporaryDirectory() as directory:
                event = Path(directory) / 'event.json'
                event.write_text(json.dumps({'schedule': '0 0 * * 6'}))
                env = {'GITHUB_REPOSITORY': REPO, 'GH_TOKEN': 'test', 'GITHUB_EVENT_PATH': str(event),
                       'GITHUB_REF': 'refs/heads/develop', 'GITHUB_EVENT_NAME': event_name, 'WEEKLY_RELEASE_MODE': mode, 'GITHUB_RUN_ATTEMPT': attempt}
                api = API()
                with self.subTest(env=env), patch.dict(os.environ, env), patch.object(release, 'GitHub', return_value=api):
                    release.main()
                self.assertEqual(api.writes, [])


if __name__ == '__main__':
    unittest.main()
