#!/usr/bin/env node
// 端到端情景：教学批次保留 + 两笔临时借用（一笔到点未开工按约收回、一笔延迟凭证归还）+ 开课核对与清退。
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const cli = fileURLToPath(new URL('../cli/workspace.mjs', import.meta.url));
const inputDir = join(root, 'input');
const db = join(root, 'db', 'cohort.sqlite');
mkdirSync(join(root, 'db'), { recursive: true });

const iso = (value) => new Date(value).toISOString();
// 基准 2026-12-04T01:00:00Z；用分钟偏移构造所有时点。
const base = Date.UTC(2026, 11, 4, 1, 0);
const t = (minute) => iso(base + minute * 60_000);

function invoke(command, actor, args, data = null) {
  const result = spawnSync(process.execPath, [cli, db, command, actor, ...args], {
    encoding: 'utf8', input: data === null ? undefined : JSON.stringify(data),
  });
  const payload = result.status === 0
    ? JSON.parse(result.stdout)
    : JSON.parse(result.stderr.trim().split('\n').find((line) => line.startsWith('{')));
  if (result.status !== 0) throw Object.assign(new Error(payload.message), { code: payload.code, payload });
  return payload;
}
const submit = (request, actor, minute, data) => invoke('submit', actor, [t(minute), request, '-'], data);
const query = (actor, minute, view, input) => invoke('query', actor, [t(minute), '-'], { view, input });
const write = (name, data) => writeFileSync(join(inputDir, name), JSON.stringify(data, null, 2));

const log = [];
function step(title, value) { log.push({ step: title, ...value }); console.log('• ' + title); }

// 1) 全站审计员登记名册（名册 JSON 已由外部文件准备）。
const initialized = invoke('init', 'auditor', [t(0), 'init', join(inputDir, '00-roster.json')]);
step('登记名册', { site: initialized.result.site, head: initialized.head });

// 2) 教学方提报同时开课批次：4 台主机各保留 2 核 / 2048 MiB / 4096 MiB 的最低保证。
const guarantee = { cores: 2, memory: 2048, scratch: 4096 };
const batchInput = {
  kind: 'propose-batch', project: 'cohort-a', title: '十二月同时开课实训批次',
  hosts: [
    { host: 'node-1', resources: guarantee },
    { host: 'node-2', resources: guarantee },
    { host: 'node-3', resources: guarantee },
    { host: 'node-4', resources: guarantee },
  ],
  start: t(1440), end: t(1560), note: '为同时开课保留一组可用工作区',
};
write('01-propose-batch.json', batchInput);
const proposed = submit('batch-propose', 'a-author', 10, batchInput);
const BATCH = proposed.result.id;
step('提报教学批次', { batch: BATCH, guarantees: proposed.result.guarantees });

// 3) 独立管理员批准批次及最低保证。
const approveInput = { kind: 'decide-batch', batch: BATCH, decision: 'approve', note: '批准批次及四项最低保证' };
write('02-approve-batch.json', approveInput);
const approved = submit('batch-approve', 'a-review', 11, approveInput);
step('管理员批准批次', { status: approved.result.status, guarantees: approved.result.guarantees.length });

// 4) 另一班组登记两笔借用意向（只表达意向，不占容量、无归还承诺）。
const loanIdle = {
  kind: 'request-loan', batch: BATCH, project: 'team-b', host: 'node-1',
  resources: { cores: 2, memory: 2048, scratch: 4096 }, start: t(300), end: t(420),
  note: '借用闲置容量，开课前归还（计划不进场）',
};
const loanLate = {
  kind: 'request-loan', batch: BATCH, project: 'team-b', host: 'node-2',
  resources: { cores: 2, memory: 2048, scratch: 4096 }, start: t(300), end: t(420),
  note: '借用闲置容量，可能延迟归还',
};
write('03-loan-idle-intent.json', loanIdle);
write('04-loan-late-intent.json', loanLate);
const idle = submit('loan-idle-intent', 'b-op', 20, loanIdle).result.id;
const late = submit('loan-late-intent', 'b-op', 21, loanLate).result.id;
const boardIntent = query('auditor', 22, 'loans', { batch: BATCH });
step('登记两笔借用意向', { counts: boardIntent.counts, intentOnly: boardIntent.items.map((x) => x.id) });

// 5) 借用方分别作出按时归还承诺；承诺通过容量校验后才真正占用。
const commitIdle = { kind: 'commit-loan', loan: idle, note: '承诺 420 前归还 node-1' };
const commitLate = { kind: 'commit-loan', loan: late, note: '承诺 420 前归还 node-2' };
write('05-commit-idle.json', commitIdle);
write('06-commit-late.json', commitLate);
submit('loan-idle-commit', 'b-op', 23, commitIdle);
submit('loan-late-commit', 'b-op', 24, commitLate);
const boardCommitted = query('auditor', 25, 'loans', { batch: BATCH });
step('两笔借用均转为有归还承诺', { statuses: Object.fromEntries(boardCommitted.items.map((x) => [x.id, x.status])) });

// 6) 仅延迟借用实际开工；未开工借用保持预约状态。
const startLate = { kind: 'start-loan', loan: late, note: 'node-2 借用开工' };
write('07-start-late.json', startLate);
submit('loan-late-start', 'b-op', 300, startLate);
step('延迟借用开工', { loan: late, at: t(300) });

// 7) 开课核对：未开工借用按约收回；已开工且未清退的 node-2 不能当作已兑现。
const confirmInput = { kind: 'confirm-batch', batch: BATCH, note: '开课确认，先核对约定资源' };
write('08-confirm-batch.json', confirmInput);
const confirmation = submit('batch-confirm', 'auditor', 1442, confirmInput).result;
step('开课确认', {
  reclaimed: confirmation.reclaimed,
  arranged: confirmation.allocations.map((x) => x.host),
  reschedule: confirmation.reschedule.map((x) => ({ host: x.host, reason: x.reason, loans: x.loans.map((l) => l.loan) })),
});

// 8) 延迟归还：node-2 凭退出摘要与完整擦除证据，由开工者之外的保管人核证归还。
const exitDigest = '1'.repeat(64);
const wipeDigest = '2'.repeat(64);
const returnInput = {
  kind: 'return-loan', loan: late, proof: { exit: exitDigest, wipe: wipeDigest },
  note: '退出工作区并完整擦除，凭证归还 node-2',
};
write('09-return-late.json', returnInput);
const returned = submit('loan-late-return', 'keeper-two', 1450, returnInput);
step('延迟借用凭证归还', { status: returned.result.status, loan: returned.result.id });

// 9) 归还后核对：node-2 现场占用清零，借用状态为 returned，批次主机均可安排。
const host2 = query('auditor', 1451, 'host', { host: 'node-2' });
const boardFinal = query('auditor', 1451, 'loans', { batch: BATCH });
const finalLoans = Object.fromEntries(boardFinal.items.map((x) => [x.id, x.status]));
step('归还后核对', { node2Occupants: host2.rows.length, loanStatuses: finalLoans });

// 10) 完整性与流水审计。
const verify = invoke('verify-state', 'auditor', []);
const audit = invoke('audit', 'auditor', []);
step('完整性核对', { verify: verify.status, audit: audit.status, through: audit.through });

write('99-summary.json', log);
console.log('\n情景办理完成，摘要写入 scenario/input/99-summary.json');
