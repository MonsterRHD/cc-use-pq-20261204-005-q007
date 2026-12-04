import { genesis } from '../storage/archive.mjs';
import { deviations, lastFrame } from '../observations/frames.mjs';
import { dimensions } from '../admission/capacity.mjs';
import { auditor } from '../policy/roster.mjs';
import { hash, own } from '../policy/values.mjs';

function fault(errors, run, field, detail) {
  errors.push({ id: run.id, field, detail });
}

function verifyRun(state, run, errors) {
  const plan = own(state.plans, run.plan);
  if (!plan || plan.fingerprint !== hash(plan.manifest) || plan.manifest.project !== run.project) {
    fault(errors, run, 'plan', '工作区方案引用或摘要不同');
  }
  if (!own(state.roster.hosts, run.host) || hash(run.profile) !== run.proof) {
    fault(errors, run, 'profile', '工作区约束摘要或主机引用不同');
  }
  for (let current = 1; current <= run.accepted; current++) {
    const observation = own(run.observations, current);
    if (!observation || observation.verdict === null) fault(errors, run, 'observation', '已裁决前缀缺记录 ' + current);
  }
  const exit = lastFrame(run);
  if (run.cleanup && (exit?.event !== 'exit' || exit.evidence !== run.cleanup.exit || run.highest !== run.accepted)) {
    fault(errors, run, 'cleanup', '清理引用的退出观察不连续或不同');
  }
  if (run.case && own(state.cases, run.case)?.run !== run.id) {
    fault(errors, run, 'case', '差异事项没有回指对应关系');
  }
  if (run.closed && (!run.cleanup || run.closed.exit !== run.cleanup.exit)) {
    fault(errors, run, 'closure', '结算缺少对应清理');
  }
  if (run.closed?.outcome === 'complete' && (deviations(run).length || run.stopRequested !== null)) {
    fault(errors, run, 'outcome', '异常或停止中的结果不可正常释放');
  }
  if (own(state.results, run.id) && run.closed?.outcome !== 'complete') {
    fault(errors, run, 'result', '公开复核记录无正常完成依据');
  }
}

function verifyBatch(state, batch, errors) {
  if (!own(state.roster.projects, batch.teachingProject)) fault(errors, { id: batch.id }, 'batch', '批次引用未知项目');
  if (!batch.decision) return;
  if (!['approve', 'return'].includes(batch.decision.status)) {
    fault(errors, batch, 'batch', '批次审批决定无效');
  }
  for (const guarantee of batch.guarantees) {
    const host = own(state.roster.hosts, guarantee.host);
    if (!host) { fault(errors, batch, 'batch', '最低保证引用未知主机'); continue; }
    if (dimensions.some((field) => guarantee.resources[field] > host.capacity[field])) {
      fault(errors, batch, 'batch', '最低保证超过主机容量');
    }
  }
  if (batch.confirmation && batch.decision.status !== 'approve') {
    fault(errors, batch, 'batch', '未批准批次不能开课确认');
  }
}

function verifyLoan(state, loan, errors) {
  const batch = own(state.batches, loan.batch);
  if (!batch) { fault(errors, loan, 'loan', '借用引用未知批次'); return; }
  if (!own(state.roster.hosts, loan.host) || !own(state.roster.projects, loan.project)) {
    fault(errors, loan, 'loan', '借用引用未知主机或项目');
  }
  const guarantee = batch.guarantees.find((entry) => entry.host === loan.host);
  if (!guarantee) fault(errors, loan, 'loan', '借用主机不在批次保留范围');
  if (loan.start < batch.proposed || loan.end > batch.start) {
    fault(errors, loan, 'loan', '借用时段超出开课前范围');
  }
  if (loan.started && !loan.committed) fault(errors, loan, 'loan', '未承诺借用不能开工');
  if (loan.reclaimed && loan.started) fault(errors, loan, 'loan', '已开工借用不能按约收回');
  if (loan.returned && (!loan.started || loan.reclaimed)) {
    fault(errors, loan, 'loan', '归还记录缺少已开工且未收回的前提');
  }
}

export function consistency(state, actor, anchor) {
  auditor(state, actor);
  const issues = [];
  for (const run of Object.values(state.runs)) verifyRun(state, run, issues);
  for (const caseItem of Object.values(state.cases)) {
    if (own(state.runs, caseItem.run)?.case !== caseItem.id) {
      issues.push({ id: caseItem.id, field: 'run', detail: '事项对应的工作区不存在' });
    }
  }
  for (const batch of Object.values(state.batches ?? {})) verifyBatch(state, batch, issues);
  for (const loan of Object.values(state.loans ?? {})) verifyLoan(state, loan, issues);
  return {
    at: state.now, head: anchor?.head ?? genesis, status: issues.length ? 'inconsistent' : 'consistent',
    runs: Object.keys(state.runs).length, cases: Object.keys(state.cases).length,
    batches: Object.keys(state.batches ?? {}).length, loans: Object.keys(state.loans ?? {}).length, issues,
  };
}
