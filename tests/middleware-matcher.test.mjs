// Chamadas de máquina (agendador e webhook do Instagram) não passam pelo middleware de login.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../middleware.ts', import.meta.url), 'utf8');
const matcher = JSON.parse(source.match(/matcher:\s*\[\s*("(?:[^"\\]|\\.)*")/)[1]);
const runs = (path) => new RegExp(`^${matcher}$`).test(path);

test('agendador e webhook ficam de fora', () => {
  for (const path of ['/api/cron/automation-worker', '/api/cron/run-followups', '/api/webhook/instagram']) {
    assert.equal(runs(path), false, path);
  }
});

test('o que depende de login continua passando', () => {
  for (const path of ['/', '/dashboard', '/dashboard/rules', '/admin', '/api/admin/automation-worker', '/onboarding', '/auth/login', '/auth/instagram/start', '/api/v1/rules', '/api/webhooks/lastlink']) {
    assert.equal(runs(path), true, path);
  }
});
