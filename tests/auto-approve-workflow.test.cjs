const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, '.github', 'workflows', name), 'utf8');
const signal = read('auto-approve-request.yml');
const approval = read('review-pr.yml');

test('PR approval separates the unprivileged signal from trusted metadata-only approval', () => {
  assert.match(signal, /pull_request:\s*\n/);
  assert.match(signal, /permissions: \{\}/);
  for (const event of ['opened', 'labeled', 'unlabeled', 'synchronize']) {
    assert.match(signal, new RegExp('- ' + event + '\\b'));
  }
  assert.doesNotMatch(signal, /pull_request_target|secrets\.|uses:|: write/);
  assert.match(approval, /workflow_run:\s*\n\s*workflows: \["Auto approve request"\]/);
  assert.match(approval, /permissions: \{\}/);
  assert.match(approval, /pull-requests: write/);
  assert.doesNotMatch(approval, /pull_request_target|uses:|actions: write|contents: write/);
  assert.match(approval, /-f event=APPROVE -f commit_id="\$run_sha"/);
});

const hasShell = process.platform !== 'win32' &&
  ['bash', 'jq'].every((command) => spawnSync(command, ['--version']).status === 0);

test('approval script fails closed and binds reviews to the current verified SHA',
  { skip: !hasShell }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-approve-test-'));
    try {
      const script = approval.split('\n        run: |\n')[1];
      assert.ok(script, 'expected inline approval script');
      fs.writeFileSync(path.join(dir, 'script.sh'), script.replace(/^ {10}/gm, ''));
      fs.writeFileSync(path.join(dir, 'gh'), [
        '#!/bin/bash',
        'set -euo pipefail',
        'if [[ "$*" == "api repos/clockcrockwork/cccDataImporter/pulls/979" ]]; then',
        '  cat "$MOCK_PR"',
        'elif [[ "$*" == "api --method POST repos/clockcrockwork/cccDataImporter/pulls/979/reviews -f event=APPROVE -f commit_id=$EXPECTED_SHA --silent" ]]; then',
        '  echo posted >> "$POST_LOG"',
        'else',
        '  exit 42',
        'fi',
        '',
      ].join('\n'), { mode: 0o700 });

      const sha = 'a'.repeat(40);
      const repo = 803579838;
      const association = { number: 979, head: { repo: { id: repo } }, base: { repo: { id: repo } } };
      const event = {
        repository: { id: repo },
        workflow_run: {
          path: '.github/workflows/auto-approve-request.yml', event: 'pull_request',
          conclusion: 'success', head_sha: sha, head_repository: { id: repo },
          pull_requests: [association],
        },
      };
      const pr = {
        number: 979, state: 'open', head: { sha, repo: { id: repo } }, base: { repo: { id: repo } },
        user: { login: 'dataupdate-merge[bot]' }, labels: [{ name: 'automated-pr' }],
      };
      const eventPath = path.join(dir, 'event.json');
      const prPath = path.join(dir, 'pr.json');
      const postLog = path.join(dir, 'posted');
      const env = {
        ...process.env, PATH: dir + path.delimiter + process.env.PATH,
        GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: 'clockcrockwork/cccDataImporter',
        GITHUB_REPOSITORY_OWNER: 'clockcrockwork', MOCK_PR: prPath,
        POST_LOG: postLog, EXPECTED_SHA: sha,
      };
      const run = (name, change, expectedPost, expectedStatus = 0) => {
        const e = JSON.parse(JSON.stringify(event));
        const p = JSON.parse(JSON.stringify(pr));
        change(e, p);
        fs.writeFileSync(eventPath, JSON.stringify(e));
        fs.writeFileSync(prPath, JSON.stringify(p));
        fs.rmSync(postLog, { force: true });
        const result = spawnSync('bash', [path.join(dir, 'script.sh')], { env, encoding: 'utf8' });
        assert.equal(result.status, expectedStatus, name + ': ' + result.stderr);
        assert.equal(fs.existsSync(postLog), expectedPost, name);
      };

      run('trusted daily bot', () => {}, true);
      run('owner without label', (_, p) => { p.user.login = 'clockcrockwork'; p.labels = []; }, true);
      run('labeled dependabot', (_, p) => { p.user.login = 'dependabot[bot]'; }, true);
      run('unlabeled dependabot', (_, p) => { p.user.login = 'dependabot[bot]'; p.labels = []; }, false);
      run('removed label', (_, p) => { p.labels = []; }, false);
      run('untrusted author', (_, p) => { p.user.login = 'stranger'; }, false);
      run('stale head', (_, p) => { p.head.sha = 'b'.repeat(40); }, false);
      run('closed PR', (_, p) => { p.state = 'closed'; }, false);
      run('fork', (_, p) => { p.head.repo.id = 99; }, false);
      run('missing association', (e) => { e.workflow_run.pull_requests = []; }, false);
      run('ambiguous association', (e) => {
        e.workflow_run.pull_requests.push({ ...association, number: 980 });
      }, false);
      run('wrong source workflow', (e) => { e.workflow_run.path = 'other.yml'; }, false, 1);
      run('wrong source repo', (e) => { e.workflow_run.head_repository.id = 99; }, false, 1);
      run('wrong source event', (e) => { e.workflow_run.event = 'push'; }, false, 1);
      run('failed source run', (e) => { e.workflow_run.conclusion = 'failure'; }, false, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
