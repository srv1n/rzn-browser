"""Inventory the timing controls declared in canonical workflow manifests at a Git revision."""
import argparse
import collections
import csv
import json
import re
import subprocess
import sys

FIXED = 'wait_for_timeout'
CONDITIONAL = {'wait_for_element', 'wait_for_navigation'}
TIMING_FIELDS = {'wait', 'wait_after_ms', 'scroll_delay', 'delay_ms', 'ms'}
SCRIPT_TIMING = re.compile(r'\b(setTimeout|setInterval|sleep|delay|wait|pause|requestAnimationFrame|MutationObserver)\s*\(')


def git(*args):
    return subprocess.check_output(['git', *args], text=True)


def classify(workflow, step, label):
    if (workflow, step) in {('linkedin/company', 's1'), ('linkedin/company-jobs', 's1'), ('linkedin/company', 's10')}:
        return 'dwell', 'Explicit interval between page actions'
    if workflow.startswith(('g2/', 'capterra/')) and ('think' in step or 'dwell' in step or step.startswith('s3_')):
        return 'dwell', 'Explicit pause in workflow reading sequence'
    if workflow == 'hn/submit_comment' and step in {'s1b', 's2b', 's3b', 's4b'}:
        return 'dwell', 'Explicit reading interval'
    if workflow == 'airbnb/search' and step in {'s29', 's33'}:
        return 'observation', 'Time set aside to view changing page content'
    if workflow == 'book/get' and step.startswith('countdown_wait_'):
        return 'unresolved', 'Partner countdown or navigation; requires separate verification before any change'
    if workflow == 'arxiv/search' and step == 's5':
        return 'readiness', 'Pilot: rendered result fields must belong to the requested search'
    if workflow.startswith('chatgpt/') and (step == 's3' or 'render' not in label.lower()):
        return 'unresolved', 'Verify application state or external effect before changing'
    if any(word in label.lower() for word in ('hydrate', 'navigation', 'mount', 'route', 'result', 'render', 'load')):
        return 'readiness', 'Author names the readiness intent; equivalent predicate is not established here'
    return 'unresolved', 'The purpose or a safe replacement for this elapsed interval is unverified'


def audit(rev, rows):
    paths = [p for p in git('ls-tree', '-r', '--name-only', rev, '--', 'workflows').splitlines() if p.endswith('.json')]
    counts = collections.Counter()
    for path in paths:
        manifest = json.loads(git('show', f'{rev}:{path}'))
        if not isinstance(manifest, dict) or manifest.get('schema_version') != 'rzn.workflow_manifest':
            counts['nonmanifest JSON'] += 1
            continue
        counts['manifests'] += 1
        workflow = manifest['id']
        for step in manifest['steps']:
            action = step['action']
            kind = action['kind']
            inputs = action.get('inputs', {})
            step_id = step['id']
            label = step.get('name', '')
            if kind == FIXED:
                group, reason = classify(workflow, step_id, label)
                rows.writerow([path, workflow, step_id, kind, step.get('timeout_ms', 'default'), group, label, reason])
                counts[kind] += 1
                counts[f'fixed / {group}'] += 1
            elif kind in CONDITIONAL:
                rows.writerow([path, workflow, step_id, kind, step.get('timeout_ms', 'default'), 'readiness', label, 'Existing predicate; the timeout is a budget'])
                counts[kind] += 1
            elif kind == 'request_user_intervention':
                rows.writerow([path, workflow, step_id, kind, step.get('timeout_ms', 'default'), 'unresolved', label, 'Operator approval gate; do not reinterpret as elapsed time'])
                counts[kind] += 1
            for key, value in inputs.items():
                if key not in TIMING_FIELDS:
                    continue
                counts[key] += 1
                if key == 'wait':
                    group, reason = 'readiness', 'Navigation event selection'
                elif key == 'scroll_delay':
                    group, reason = 'observation', 'Wait between scroll and resampling the list'
                elif value == 0:
                    group, reason = 'unresolved', 'Explicit zero; no elapsed interval'
                else:
                    group, reason = 'unresolved', 'Action pacing or readiness; preserve until verified'
                rows.writerow([path, workflow, step_id, key, value, group, label, reason])
            script = inputs.get('script')
            if isinstance(script, str):
                counts['script-bearing inputs'] += 1
                if kind == 'execute_javascript':
                    counts['execute_javascript steps'] += 1
                for ordinal, match in enumerate(SCRIPT_TIMING.finditer(script), 1):
                    name = match[1]
                    counts[f'script {name}'] += 1
                    group, reason = ('readiness', 'DOM observation; verify the predicate and its identity')
                    if name != 'MutationObserver':
                        group, reason = 'unresolved', 'Embedded timer or helper use; no change without tracing its purpose'
                    # A script can define one timer wrapper and call it repeatedly. These are source
                    # locations, not occurrences per run. Include an ordinal and the script line.
                    location = f'{ordinal} at script line {1 + script.count(chr(10), 0, match.start())}'
                    rows.writerow([path, workflow, step_id, f'script {name}', location, group, label, reason])
    return counts


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('revision', nargs='?', default='0d2fb520f23e98c1b5375c20c837e8af5d9f46c9')
    args = parser.parse_args()
    writer = csv.writer(sys.stdout, delimiter='\t', lineterminator='\n')
    writer.writerow(['path', 'workflow', 'step', 'control', 'ms_or_location', 'class', 'label', 'basis'])
    counts = audit(args.revision, writer)
    print(json.dumps(dict(sorted(counts.items()))), file=sys.stderr)
