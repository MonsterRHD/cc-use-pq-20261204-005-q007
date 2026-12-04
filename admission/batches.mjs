import { dimensions, guardSegments, sweepCapacity } from './capacity.mjs';
import { hostOf, member, projectOf, capacity as capacityShape } from '../policy/roster.mjs';
import { code, digest, ensure, hour, list, own, shape, text, time } from '../policy/values.mjs';

const day = 24 * hour;
const maxHorizon = 14 * day;
const maxDuration = 12 * hour;

export function batchOf(state, raw) {
  const record = own(state.batches, code(raw, '批次编号'));
  ensure(record, 'batch_missing', '未知教学批次');
  return record;
}

function loanOf(state, raw) {
  const record = own(state.loans, code(raw, '借用编号'));
  ensure(record, 'loan_missing', '未知临时借用');
  return record;
}

function guaranteeHosts(state, batch) {
  return batch.guarantees.map((guarantee) => hostOf(state, guarantee.host));
}

// 教学批次的最低保证：每台主机上为开课预留的资源，逐项不得超过主机容量。
function guarantees(raw, state) {
  const entries = list(raw, 1, 40, (item) => {
    shape(item, ['host', 'resources']);
    const host = hostOf(state, item.host);
    const resources = capacityShape(item.resources);
    ensure(dimensions.every((field) => resources[field] <= host.capacity[field]),
      'guarantee_capacity', '最低保证超过主机容量');
    return { host: host.id, resources };
  }, (item) => item.host);
  return entries;
}

export function proposeBatch(state, id, actor, raw, now) {
  shape(raw, ['kind', 'project', 'title', 'hosts', 'start', 'end', 'note']);
  const project = projectOf(state, raw.project);
  member(state, actor, 'author', project.id);
  ensure(!own(state.batches, id), 'batch_exists', '批次编号已使用');
  const start = time(raw.start);
  const end = time(raw.end);
  ensure(start > now && start <= now + maxHorizon, 'batch_window', '开课时间须在当前起 14 天内');
  ensure(end > start && end - start <= maxDuration, 'batch_window', '批次时长须为不超过 12 小时的未来时段');
  const wanted = new Set(list(raw.hosts, 1, 40, (value) => hostOf(state, value.host).id, (value) => value));
  const batch = {
    id, teachingProject: project.id, title: text(raw.title, '批次名称', 160),
    start, end, guarantees: guarantees(raw.hosts, state),    proposer: actor, proposed: now, note: text(raw.note, '保留说明'),
    decision: null, confirmation: null,
  };
  ensure(batch.guarantees.every((guarantee) => wanted.has(guarantee.host)),
    'guarantee_host', '最低保证主机须在批次主机范围内');
  state.batches[id] = batch;
  return { id, status: 'proposed', start, end, guarantees: batch.guarantees.length };
}

// 批准时核对最低保证在开课窗口内可与既有保留、已承诺借用和工作区共存。
function guaranteeFeasible(state, batch, now) {
  for (const guarantee of batch.guarantees) {
    const host = hostOf(state, guarantee.host);
    const others = guardSegments(state, batch.start, batch.end, (candidate) => candidate === host.id);
    const result = sweepCapacity(state, { from: batch.start, until: batch.end }, host.capacity,
      (run) => run.host === host.id, others, guarantee.resources);
    ensure(result.available, 'guarantee_capacity', '主机 ' + host.id + ' 无法在开课窗口满足最低保证');
  }
}

export function decideBatch(state, actor, raw, now) {
  shape(raw, ['kind', 'batch', 'decision', 'note']);
  const batch = batchOf(state, raw.batch);
  member(state, actor, 'reviewer', batch.teachingProject);
  ensure(actor !== batch.proposer, 'self_review', '批次审批须由独立管理员办理');
  ensure(!batch.decision && !batch.confirmation, 'batch_decided', '批次已办理决定');
  ensure(['approve', 'return'].includes(raw.decision), 'decision', '不支持的审批决定');
  if (raw.decision === 'approve') guaranteeFeasible(state, batch, now);
  batch.decision = { by: actor, status: raw.decision, at: now, note: text(raw.note, '审批意见') };
  return { id: batch.id, status: batch.decision.status, guarantees: batch.guarantees };
}

function loanWindow(state, batch, raw, now) {
  ensure(batch.decision?.status === 'approve' && !batch.confirmation,
    'batch_not_open', '只能向已批准且未开课确认的批次登记借用');
  const project = projectOf(state, raw.project);
  const host = hostOf(state, raw.host);
  const guarantee = batch.guarantees.find((entry) => entry.host === host.id);
  ensure(guarantee, 'guarantee_host', '借用主机不在批次保留范围内');
  const resources = capacityShape(raw.resources);
  ensure(dimensions.every((field) => resources[field] <= host.capacity[field]),
    'loan_capacity', '借用资源超过主机容量');
  const start = time(raw.start);
  const end = time(raw.end);
  ensure(start >= now && end > start, 'loan_window', '借用时段无效');
  ensure(end <= batch.start, 'loan_window', '借用必须在开课前归还');
  return { project, host, guarantee, resources, start, end };
}

// 第一步：仅登记借用意向，不占用容量，也不构成归还承诺。
export function requestLoan(state, id, actor, raw, now) {
  shape(raw, ['kind', 'batch', 'project', 'host', 'resources', 'start', 'end', 'note']);
  const batch = batchOf(state, raw.batch);
  const window = loanWindow(state, batch, raw, now);
  member(state, actor, 'operator', window.project.id, window.host.id);
  ensure(!own(state.loans, id), 'loan_exists', '借用编号已使用');
  const record = {
    id, batch: batch.id, project: window.project.id, host: window.host.id,
    resources: window.resources, start: window.start, end: window.end,
    operator: actor, requested: now, note: text(raw.note, '借用说明'),
    committed: null, started: null, reclaimed: null, returned: null, cancelled: null,
  };
  state.loans[id] = record;
  return { id, status: 'intent', host: record.host, start: record.start, end: record.end };
}

// 第二步：借用方确认按时归还，校验容量后转为有归还承诺的预约。
export function commitLoan(state, actor, raw, now) {
  shape(raw, ['kind', 'loan', 'note']);
  const loan = loanOf(state, raw.loan);
  member(state, actor, 'operator', loan.project, loan.host);
  ensure(actor === loan.operator && !loan.committed && !loan.cancelled && !loan.reclaimed && !loan.returned,
    'loan_commit', '只有未承诺的借用意向可由本人确认');
  const host = hostOf(state, loan.host);
  const project = projectOf(state, loan.project);
  const bounds = { from: loan.start, until: loan.end };
  const hostCheck = sweepCapacity(state, bounds, host.capacity, (run) => run.host === host.id,
    guardSegments(state, loan.start, loan.end, (candidateHost) => candidateHost === host.id), loan.resources);
  ensure(hostCheck.available, 'host_capacity', '主机在借用时段的隔离容量不足');
  // 项目维度统计全部固定占用段（批次保留与所有已承诺借用）。
  const projectCheck = sweepCapacity(state, bounds, project.limit,
    (run) => run.project === loan.project,
    guardSegments(state, loan.start, loan.end, () => true), loan.resources);
  ensure(projectCheck.available, 'project_capacity', '借用项目在该时段的总容量不足');
  loan.committed = { at: now, by: actor, note: text(raw.note, '归还承诺') };
  return { id: loan.id, status: 'committed', end: loan.end };
}

export function startLoan(state, actor, raw, now) {
  shape(raw, ['kind', 'loan', 'note']);
  const loan = loanOf(state, raw.loan);
  member(state, actor, 'operator', loan.project, loan.host);
  ensure(loan.committed && !loan.started && !loan.reclaimed && !loan.returned && !loan.cancelled,
    'loan_start', '借用尚未承诺或已结束');
  ensure(now >= loan.start && now < loan.end, 'loan_window', '不在借用有效窗口内');
  ensure(!own(state.frozenHosts, loan.host), 'host_policy', '主机已限制，无法开工');
  loan.started = { at: now, by: actor };
  return { id: loan.id, status: 'started' };
}

export function cancelLoan(state, actor, raw, now) {
  shape(raw, ['kind', 'loan', 'note']);
  const loan = loanOf(state, raw.loan);
  member(state, actor, 'operator', loan.project, loan.host);
  ensure(actor === loan.operator && !loan.committed && !loan.cancelled,
    'loan_cancel', '仅本人未承诺的借用意向可撤销');
  loan.cancelled = { at: now, reason: text(raw.note, '撤销理由') };
  return { id: loan.id, status: 'cancelled' };
}

// 到点未开工的已承诺借用：管理员可按约收回，无需退出与清理证据。
export function reclaimLoan(state, actor, raw, now) {
  shape(raw, ['kind', 'loan', 'note']);
  const loan = loanOf(state, raw.loan);
  member(state, actor, 'custodian', loan.project, loan.host);
  ensure(loan.committed && !loan.reclaimed && !loan.returned, 'loan_reclaim', '借用不在可收回状态');
  ensure(!loan.started, 'loan_started', '已开工容量不能按约收回，须凭退出与清理证据归还');
  loan.reclaimed = { at: now, by: actor, reason: text(raw.note, '收回理由') };
  return { id: loan.id, status: 'reclaimed' };
}

// 已开工借用的延迟归还：必须凭退出摘要与完整擦除证据，由独立保管人办理。
export function returnLoan(state, actor, raw, now) {
  shape(raw, ['kind', 'loan', 'proof', 'note']);
  const loan = loanOf(state, raw.loan);
  member(state, actor, 'custodian', loan.project, loan.host);
  shape(raw.proof, ['exit', 'wipe']);
  const exit = digest(raw.proof.exit);
  const wipe = digest(raw.proof.wipe);
  ensure(loan.committed && loan.started && !loan.returned && !loan.reclaimed,
    'loan_return', '只有已开工且未归还的借用可凭证归还');
  ensure(actor !== loan.started.by, 'loan_independence', '归还须由开工者之外的保管人核证');
  state.loanProofs ??= {};
  for (const proof of [exit, wipe]) {
    ensure(!own(state.loanProofs, proof), 'proof_exists', '该归还证据已使用过');
  }
  loan.returned = { at: now, by: actor, exit, wipe, note: text(raw.note, '归还说明') };
  state.loanProofs[exit] = { loan: loan.id, at: now };
  state.loanProofs[wipe] = { loan: loan.id, at: now };
  return { id: loan.id, status: 'returned', at: now };
}

export function loanStatus(loan, at) {
  if (loan.cancelled) return 'cancelled';
  if (loan.reclaimed) return 'reclaimed';
  if (loan.returned) return 'returned';
  if (loan.started) return loan.end <= at ? 'overdue' : 'started';
  if (loan.committed) return loan.end <= at ? 'commitment_overdue' : 'committed';
  return 'intent';
}

function outstanding(loan) {
  return loan.committed && !loan.reclaimed && !loan.returned && !loan.cancelled;
}

// 开课确认：先自动收回未开工借用，再逐台核对最低保证，可用的正式安排，不足的记录改期理由。
export function confirmBatch(state, actor, raw, now) {
  shape(raw, ['kind', 'batch', 'note']);
  const batch = batchOf(state, raw.batch);
  member(state, actor, 'auditor', batch.teachingProject);
  ensure(batch.decision?.status === 'approve' && !batch.confirmation, 'batch_confirm', '批次未批准或已确认');
  ensure(now >= batch.start, 'batch_confirm', '尚未到开课时间');
  const reclaimed = [];
  const blockers = {};
  for (const loan of Object.values(state.loans)) {
    if (loan.batch !== batch.id || !outstanding(loan)) continue;
    if (!loan.started) {
      loan.reclaimed = { at: now, by: actor, reason: 'batch_confirm' };
      reclaimed.push(loan.id);
    } else {
      (blockers[loan.host] ??= []).push(loan);
    }
  }
  const allocations = [];
  const reschedule = [];
  for (const guarantee of batch.guarantees) {
    const host = hostOf(state, guarantee.host);
    const guards = guardSegments(state, batch.start, batch.end, (candidateHost) => candidateHost === host.id);
    const result = sweepCapacity(state, { from: batch.start, until: batch.end }, host.capacity,
      (run) => run.host === host.id, guards, guarantee.resources);
    // 已开工未清退的借用所在主机，即使数字上仍有余量也不能当作已兑现的可用容量。
    const blocked = blockers[host.id] ?? [];
    if (result.available && !blocked.length) {
      allocations.push({ host: host.id, resources: guarantee.resources, status: 'arranged' });
    } else {
      const loans = blocked.map((loan) => ({ loan: loan.id, project: loan.project,
        resources: loan.resources, reason: 'borrowed_capacity_not_cleared' }));
      reschedule.push({ host: host.id, resources: guarantee.resources,
        reason: loans.length ? 'awaiting_borrower_cleanup' : 'capacity_shortage',
        first: result.first, loans });
    }
  }
  batch.confirmation = {
    at: now, by: actor, note: text(raw.note, '开课确认说明'),
    allocations, reschedule, reclaimed,
  };
  return { id: batch.id, status: 'confirmed', allocations, reschedule, reclaimed };
}

export function batchView(state, actor, raw, at) {
  shape(raw, ['batch']);
  const batch = batchOf(state, raw.batch);
  member(state, actor, 'auditor', batch.teachingProject);
  const loans = Object.values(state.loans).filter((loan) => loan.batch === batch.id)
    .map((loan) => ({ id: loan.id, host: loan.host, project: loan.project, status: loanStatus(loan, at),
      committed: Boolean(loan.committed), start: loan.start, end: loan.end }));
  return { ...batch, hosts: guaranteeHosts(state, batch).map((host) => host.id), loans };
}

export function loanBoard(state, actor, raw, at) {
  shape(raw, [], ['batch', 'host']);
  if (raw.batch) {
    const batch = batchOf(state, raw.batch);
    member(state, actor, 'auditor', batch.teachingProject);
  } else {
    for (const project of Object.keys(state.roster.projects)) member(state, actor, 'auditor', project);
  }
  const rows = Object.values(state.loans)
    .filter((loan) => (raw.batch === undefined || loan.batch === raw.batch) &&
      (raw.host === undefined || loan.host === raw.host))
    .map((loan) => ({
      id: loan.id, batch: loan.batch, host: loan.host, project: loan.project,
      resources: loan.resources, start: loan.start, end: loan.end,
      intent: !loan.committed && !loan.cancelled, committed: Boolean(loan.committed),
      status: loanStatus(loan, at),
      reclaimed: loan.reclaimed?.at ?? null, returned: loan.returned?.at ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id, 'en'));
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return { counts, items: rows };
}
