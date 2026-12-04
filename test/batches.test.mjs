import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, proposal } from '../examples/data.mjs';
import { setup } from './setup.mjs';

// small 容量为 { cores: 2, memory: 512, scratch: 1024 }；large 为 { cores: 4, memory: 4096, scratch: 8192 }。
const smallHalf = { cores: 1, memory: 256, scratch: 512 };
const smallFull = { cores: 2, memory: 512, scratch: 1024 };
const largeHalf = { cores: 2, memory: 2048, scratch: 4096 };
const quarter = { cores: 1, memory: 256, scratch: 512 };
const exitProof = 'd'.repeat(64);
const wipeProof = 'e'.repeat(64);

function batchProposal(overrides = {}) {
  return {
    kind: 'propose-batch', project: 'classroom', title: '十二月同时开课实训批次',
    hosts: [
      { host: 'small', resources: smallHalf },
      { host: 'large', resources: largeHalf },
    ],
    start: at(1440), end: at(1500), note: '保留一组可用工作区', ...overrides,
  };
}

function proposeApprovedBatch(f, id = 'cohort', overrides = {}) {
  f.run(id, 'teacher', 100, batchProposal(overrides));
  return f.run('approve-' + id, 'review', 101, {
    kind: 'decide-batch', batch: id, decision: 'approve', note: '批准批次及最低保证',
  });
}

test('批次保留需要独立管理员批准，且最低保证可在开课窗口满足', (t) => {
  const f = setup();
  t.after(() => f.ledger.close());
  assert.throws(() => f.run('cohort', 'desk', 100, batchProposal()), { code: 'scope' });
  // designer 同时具备 author/reviewer，由本人提报再本人审批可触发独立审批校验。
  f.run('cohort', 'designer', 100, batchProposal());
  assert.throws(() => f.run('self', 'designer', 101, {
    kind: 'decide-batch', batch: 'cohort', decision: 'approve', note: '自批',
  }), { code: 'self_review' });
  // 由独立管理员 review 批准。
  const approved = f.run('approve-cohort', 'review', 101, {
    kind: 'decide-batch', batch: 'cohort', decision: 'approve', note: '批准批次及最低保证',
  });
  assert.equal(approved.status, 'approve');
  assert.deepEqual(approved.guarantees.map((row) => row.host).sort(), ['large', 'small']);
  const view = f.read('batch', { batch: 'cohort' }, 102);
  assert.equal(view.decision.status, 'approve');
  assert.equal(view.confirmation, null);
});

test('借用意向不占容量，只有归还承诺通过容量校验后才占用', (t) => {
  const f = setup();
  t.after(() => f.ledger.close());
  proposeApprovedBatch(f);
  const intent = f.run('loan-intent', 'desk', 200, {
    kind: 'request-loan', batch: 'cohort', project: 'classroom', host: 'small',
    resources: smallFull, start: at(300), end: at(400), note: '另一组希望借用闲置容量',
  });
  assert.equal(intent.status, 'intent');
  let board = f.read('loans', { batch: 'cohort' }, 201);
  assert.equal(board.items[0].intent, true);
  assert.equal(board.items[0].committed, false);
  // 同一时段第二笔意向可登记；承诺时容量冲突会被拒绝。
  f.run('loan-intent-2', 'desk', 202, {
    kind: 'request-loan', batch: 'cohort', project: 'classroom', host: 'small',
    resources: smallFull, start: at(300), end: at(400), note: '重复意向',
  });
  const committed = f.run('loan-commit', 'desk', 203, {
    kind: 'commit-loan', loan: 'loan-intent', note: '承诺开课前归还',
  });
  assert.equal(committed.status, 'committed');
  assert.throws(() => f.run('loan-commit-2', 'desk', 204, {
    kind: 'commit-loan', loan: 'loan-intent-2', note: '也想承诺',
  }), { code: 'host_capacity' });
  board = f.read('loans', { batch: 'cohort' }, 205);
  const rows = Object.fromEntries(board.items.map((row) => [row.id, row]));
  assert.equal(rows['loan-intent'].committed, true);
  assert.equal(rows['loan-intent-2'].status, 'intent');
});

test('开课窗口的最低保证会挡住普通预约，借用结束后恢复', (t) => {
  const f = setup();
  t.after(() => f.ledger.close());
  // 显式批准一个覆盖开课窗口的普通实验方案（审批窗口最长 48 小时）。
  const plan = f.run('class-plan', 'teacher', 1, {
    kind: 'propose', manifest: {
      project: 'classroom', title: '普通课内练习', image: 'a'.repeat(64),
      workingSet: { cores: 2, memory: 2048, scratch: 4096 }, minutes: 20,
      inputs: [{ id: 'local', digest: 'b'.repeat(64), class: 'public', readOnly: true }],
      resultClass: 'summary', outputs: ['summary'],
    },
  });
  f.run('class-approval', 'review', 2, {
    kind: 'decide', plan: plan.id, fingerprint: plan.fingerprint,
    decision: 'approve', until: at(1500), note: '批准',
  });
  // 批次保留开课窗口 600–660，整台 large 被最低保证占住。
  f.run('cohort', 'teacher', 100, {
    kind: 'propose-batch', project: 'classroom', title: '开课批次',
    hosts: [{ host: 'large', resources: { cores: 4, memory: 4096, scratch: 8192 } }],
    start: at(600), end: at(660), note: '保留整台 large',
  });
  f.run('approve-cohort', 'review', 101, {
    kind: 'decide-batch', batch: 'cohort', decision: 'approve', note: '批准批次及最低保证',
  });
  // 开课窗口内整台 large 被保证保留，普通预约不能占用。
  assert.throws(() => f.book('in-window', 200, 'class-plan', 'large', 610), { code: 'host_capacity' });
  // 窗口外（批次开始之前）不受影响。
  const outside = f.book('outside', 200, 'class-plan', 'large', 300);
  assert.equal(f.read('run', { run: outside.id }, 300).host, 'large');
});

test('到点未开工的已承诺借用由管理员按约收回，无需清理证据', (t) => {
  const f = setup();
  t.after(() => f.ledger.close());
  proposeApprovedBatch(f);
  f.run('idle-loan', 'desk', 200, {
    kind: 'request-loan', batch: 'cohort', project: 'classroom', host: 'small',
    resources: quarter, start: at(300), end: at(400), note: '临时借用',
  });
  f.run('idle-commit', 'desk', 201, { kind: 'commit-loan', loan: 'idle-loan', note: '按时归还' });
  assert.throws(() => f.run('operator-reclaim', 'desk', 1430, {
    kind: 'reclaim-loan', loan: 'idle-loan', note: '本人不能收回',
  }), { code: 'scope' });
  const reclaimed = f.run('reclaim', 'keeper', 1430, {
    kind: 'reclaim-loan', loan: 'idle-loan', note: '未开工，按约收回',
  });
  assert.equal(reclaimed.status, 'reclaimed');
  assert.throws(() => f.run('reclaim-again', 'keeper', 1431, {
    kind: 'reclaim-loan', loan: 'idle-loan', note: '重复收回',
  }), { code: 'loan_reclaim' });
  const record = f.read('loans', { batch: 'cohort' }, 1432).items.find((row) => row.id === 'idle-loan');
  assert.equal(record.status, 'reclaimed');
});

test('已开工借用只能凭退出与擦除证据由独立保管人归还，未清退不能算兑现', (t) => {
  const f = setup();
  t.after(() => f.ledger.close());
  proposeApprovedBatch(f);
  f.run('late-loan', 'desk', 200, {
    kind: 'request-loan', batch: 'cohort', project: 'classroom', host: 'large',
    resources: largeHalf, start: at(300), end: at(400), note: '可能延迟的借用',
  });
  f.run('late-commit', 'desk', 201, { kind: 'commit-loan', loan: 'late-loan', note: '承诺归还' });
  f.run('late-start', 'desk', 300, { kind: 'start-loan', loan: 'late-loan', note: '开工' });
  // 已开工不能按约收回。
  assert.throws(() => f.run('force-reclaim', 'keeper', 1430, {
    kind: 'reclaim-loan', loan: 'late-loan', note: '尝试按约收回',
  }), { code: 'loan_started' });
  // 开工者 desk 不具备保管人职责，无权办理归还。
  assert.throws(() => f.run('self-return', 'desk', 1435, {
    kind: 'return-loan', loan: 'late-loan', proof: { exit: exitProof, wipe: wipeProof }, note: '自证',
  }), { code: 'scope' });
  // keeper 与开工者 desk 相互独立，可凭退出与擦除证据核证归还。
  const returned = f.run('return', 'keeper', 1438, {
    kind: 'return-loan', loan: 'late-loan', proof: { exit: exitProof, wipe: wipeProof }, note: '退出并完整擦除',
  });
  assert.equal(returned.status, 'returned');
  // 同一笔借用重复归还会被拒绝，且已用证据不能再次登记。
  assert.throws(() => f.run('double-return', 'keeper-next', 1439, {
    kind: 'return-loan', loan: 'late-loan', proof: { exit: exitProof, wipe: wipeProof }, note: '重复归还',
  }), { code: 'loan_return' });
});

test('开课确认先收回未开工借用，对延迟未清退的主机记录改期，可安排部分正式落地', (t) => {
  const f = setup();
  t.after(() => f.ledger.close());
  proposeApprovedBatch(f);
  // small 上一笔未开工借用；large 上一笔已开工且延迟未清退。
  f.run('idle-loan', 'desk', 200, {
    kind: 'request-loan', batch: 'cohort', project: 'classroom', host: 'small',
    resources: quarter, start: at(300), end: at(400), note: '闲置借用',
  });
  f.run('idle-commit', 'desk', 201, { kind: 'commit-loan', loan: 'idle-loan', note: '承诺' });
  f.run('late-loan', 'desk', 202, {
    kind: 'request-loan', batch: 'cohort', project: 'classroom', host: 'large',
    resources: largeHalf, start: at(300), end: at(400), note: '延迟借用',
  });
  f.run('late-commit', 'desk', 203, { kind: 'commit-loan', loan: 'late-loan', note: '承诺' });
  f.run('late-start', 'desk', 300, { kind: 'start-loan', loan: 'late-loan', note: '开工' });
  const confirmation = f.run('confirm', 'auditor', 1442, {
    kind: 'confirm-batch', batch: 'cohort', note: '开课核对约定资源',
  });
  assert.equal(confirmation.status, 'confirmed');
  assert.deepEqual(confirmation.reclaimed, ['idle-loan']);
  const arranged = confirmation.allocations.map((row) => row.host);
  assert.deepEqual(arranged, ['small']);
  const blocked = confirmation.reschedule[0];
  assert.equal(blocked.host, 'large');
  assert.equal(blocked.reason, 'awaiting_borrower_cleanup');
  assert.equal(blocked.loans[0].loan, 'late-loan');
  assert.equal(blocked.loans[0].reason, 'borrowed_capacity_not_cleared');
  // 待清理没有被当成已兑现：借用仍显示 overdue，而非 returned。
  const late = f.read('loans', { batch: 'cohort' }, 1443).items.find((row) => row.id === 'late-loan');
  assert.equal(late.status, 'overdue');
  // 批次只能确认一次。
  assert.throws(() => f.run('confirm-again', 'auditor', 1444, {
    kind: 'confirm-batch', batch: 'cohort', note: '重复确认',
  }), { code: 'batch_confirm' });
  // 延迟主机凭证归还后，台账能证明该主机现在具备安排条件。
  f.run('clear-late', 'keeper-next', 1445, {
    kind: 'return-loan', loan: 'late-loan', proof: { exit: exitProof, wipe: wipeProof }, note: '补清理后归还',
  });
  const after = f.read('loans', { batch: 'cohort' }, 1446).items.find((row) => row.id === 'late-loan');
  assert.equal(after.status, 'returned');
  const host = f.read('host', { host: 'large' }, 1446);
  assert.equal(host.rows.length, 0);
  assert.equal(f.ledger.audit('auditor').status, 'verified');
});

test('未承诺的借用意向可由本人撤销，且不进入开课确认的收回清单', (t) => {
  const f = setup();
  t.after(() => f.ledger.close());
  proposeApprovedBatch(f);
  f.run('wish', 'desk', 200, {
    kind: 'request-loan', batch: 'cohort', project: 'classroom', host: 'small',
    resources: quarter, start: at(300), end: at(400), note: '只是意向',
  });
  const cancelled = f.run('cancel-wish', 'desk', 250, { kind: 'cancel-loan', loan: 'wish', note: '放弃' });
  assert.equal(cancelled.status, 'cancelled');
  const confirmation = f.run('confirm', 'auditor', 1442, {
    kind: 'confirm-batch', batch: 'cohort', note: '开课',
  });
  assert.deepEqual(confirmation.reclaimed, []);
  assert.deepEqual(confirmation.reschedule, []);
  assert.deepEqual(confirmation.allocations.map((row) => row.host).sort(), ['large', 'small']);
});

test('借用不得跨出开课时间，且受控主机隔离级别仍受名册约束', (t) => {
  const f = setup();
  t.after(() => f.ledger.close());
  proposeApprovedBatch(f);
  assert.throws(() => f.run('too-late', 'desk', 200, {
    kind: 'request-loan', batch: 'cohort', project: 'classroom', host: 'small',
    resources: quarter, start: at(1400), end: at(1450), note: '跨过开课',
  }), { code: 'loan_window' });
  assert.throws(() => f.run('unknown-host', 'desk', 200, {
    kind: 'request-loan', batch: 'cohort', project: 'classroom', host: 'public',
    resources: quarter, start: at(300), end: at(400), note: '不在保留范围',
  }), { code: 'guarantee_host' });
  void proposal;
});
