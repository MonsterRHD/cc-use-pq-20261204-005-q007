import { ensure } from '../policy/values.mjs';

export const dimensions = ['cores', 'memory', 'scratch'];
const zero = () => ({ cores: 0, memory: 0, scratch: 0 });

function occupied(run, at) {
  if (run.closed) return null;
  if (run.started) return { from: run.started.at, until: Infinity };
  return run.end <= at || run.cancelled ? null : { from: run.start, until: run.end };
}

function change(total, resource, sign) {
  for (const field of dimensions) total[field] += sign * resource[field];
}

export function within(wanted, maximum) {
  return dimensions.every((field) => wanted[field] <= maximum[field]);
}

// 把占用段裁剪到窗口内，转成带方向的扫线事件。
function sweepEvents(bounds, segments, maximum) {
  const events = [];
  for (const segment of segments) {
    const from = Math.max(bounds.from, segment.from);
    const until = Math.min(bounds.until, segment.until);
    if (from >= until) continue;
    events.push({ at: from, direction: 1, resource: segment.resources, maximum });
    events.push({ at: until, direction: -1, resource: segment.resources, maximum });
  }
  return events;
}

function runSweep(events, requested = null) {
  const total = zero();
  const high = zero();
  let first = null;
  events.sort((a, b) => a.at - b.at || a.direction - b.direction);
  for (const event of events) {
    change(total, event.resource, event.direction);
    if (event.direction < 0) continue;
    for (const field of dimensions) high[field] = Math.max(high[field], total[field]);
    const wanted = requested ?? zero();
    if (!first && dimensions.some((field) => wanted[field] + total[field] > event.maximum[field])) {
      first = { at: event.at, fields: dimensions.filter(
        (field) => wanted[field] + total[field] > event.maximum[field]) };
    }
  }
  return { available: !first, first, peak: high };
}

export function capacityAt(state, bounds, select, maximum, requested, time) {
  const events = [];
  const relevant = Object.values(state.runs).filter(select);
  for (const run of relevant) {
    const period = occupied(run, time);
    if (!period) continue;
    events.push(...sweepEvents(bounds, [{ from: period.from, until: period.until, resources: run.resources }], maximum));
  }
  if (!events.length && !within(requested, maximum)) {
    return { available: false, first: { at: bounds.from, fields: dimensions.filter(
      (field) => requested[field] > maximum[field]) }, peak: zero() };
  }
  return runSweep(events, requested);
}

// 给定窗口内某台主机（或某个项目）在工作区之外的固定占用段：教学批次保留与已承诺借用。
export function guardSegments(state, from, until, pick) {
  const segments = [];
  for (const batch of Object.values(state.batches ?? {})) {
    if (batch.decision?.status !== 'approve') continue;
    for (const guarantee of batch.guarantees) {
      if (!pick(guarantee.host, batch.teachingProject)) continue;
      segments.push({ from: batch.start, until: batch.end, resources: guarantee.resources });
    }
  }
  for (const loan of Object.values(state.loans ?? {})) {
    if (!loan.committed || loan.reclaimed || loan.returned || !pick(loan.host, loan.project)) continue;
    // 已开工而未凭证归还的容量视为仍占用，即使超过预计结束时间，与已启动工作区一致。
    const loanUntil = loan.started ? Infinity : loan.end;
    segments.push({ from: loan.start, until: loanUntil, resources: loan.resources });
  }
  // 区间相交即可：段在窗口内、覆盖窗口或与窗口部分重叠都计入。
  return segments.filter((segment) => segment.from < until && segment.until > from);
}

// 工作区占用与固定占用段合并后，再叠加待申请资源 requested 的峰值评估。
export function sweepCapacity(state, bounds, maximum, select, segments = [], requested = zero()) {
  const all = [...segments];
  for (const run of Object.values(state.runs).filter(select)) {
    const period = occupied(run, bounds.from);
    if (period) all.push({ from: period.from, until: period.until, resources: run.resources });
  }
  const events = sweepEvents(bounds, all, maximum);
  if (!events.length && !within(requested, maximum)) {
    return { available: false, first: { at: bounds.from, fields: dimensions.filter(
      (field) => requested[field] > maximum[field]) }, peak: zero() };
  }
  return runSweep(events, requested);
}

export function checkCapacity(state, task, host, from, until, time, except = null, extra = []) {
  const bounds = { from, until };
  const project = state.roster.projects[task.manifest.project];
  const other = (run) => run.id !== except;
  const wanted = task.manifest.workingSet;
  return {
    host: capacityAt(state, bounds, (run) => other(run) && run.host === host.id, host.capacity, wanted, time),
    project: capacityAt(state, bounds, (run) => other(run) && run.project === project.id, project.limit,
      wanted, time),
    guardHost: sweepCapacity(state, bounds, host.capacity, (run) => other(run) && run.host === host.id,
      guardSegments(state, from, until, (candidate) => candidate === host.id).concat(extra), wanted),
    guardProject: sweepCapacity(state, bounds, project.limit, (run) => other(run) && run.project === project.id,
      guardSegments(state, from, until, () => true).concat(extra), wanted),
  };
}

export function requireCapacity(result) {
  ensure(result.host.available && result.guardHost.available, 'host_capacity', '主机在该时间段的隔离容量不足');
  ensure(result.project.available && result.guardProject.available, 'project_capacity', '项目在该时间段的总容量不足');
}

export function occupancy(state, host, at) {
  const rows = [];
  const totals = zero();
  for (const run of Object.values(state.runs)) {
    if (run.host !== host || run.closed || run.cancelled) continue;
    if (run.started) {
      change(totals, run.resources, 1);
      rows.push({ id: run.id, project: run.project, status: run.end <= at ? 'overdue' : 'occupied', end: run.end });
    } else if (at < run.end) {
      rows.push({ id: run.id, project: run.project, status: 'reserved', start: run.start, end: run.end });
    }
  }
  return { totals, rows };
}
