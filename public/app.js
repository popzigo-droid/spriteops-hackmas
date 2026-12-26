'use strict';

function byId(id) {
  return document.getElementById(id);
}

function clearElement(el) {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function statusPillClass(status) {
  const s = String(status ?? '').toUpperCase();
  if (s === 'HARD_STOP' || s === 'CRITICAL' || s === 'HIGH' || s === 'BLOCKED_OVER_BUDGET') {
    return 'pill pill-danger';
  }
  if (s === 'WARNING' || s === 'THROTTLED' || s === 'MEDIUM' || s === 'SAVED_IDLE') {
    return 'pill pill-warn';
  }
  if (s === 'OK' || s === 'ALLOWED' || s === 'LOW') {
    return 'pill pill-ok';
  }
  return 'pill pill-muted';
}

function actionClass(action) {
  if (action === 'STOP_BUDGET_BREACH' || action === 'ALERT_PROTECTED_INSTANCE') {
    return 'action-tag action-stop';
  }
  if (action === 'SLEEP_IDLE' || action === 'THROTTLE_HIGH_BURN') {
    return 'action-tag action-sleep';
  }
  if (action === 'KEEP_ACTIVE') {
    return 'action-tag action-keep';
  }
  return 'action-tag';
}

function fmtUsd(val, digits = 2) {
  return `$${Number(val ?? 0).toFixed(digits)}`;
}

function fmtIdle(sec) {
  const s = Math.max(0, Math.floor(Number(sec ?? 0)));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}m ${String(r).padStart(2, '0')}s`;
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(11, 19);
}

function renderFleet(fleet) {
  if (!fleet) return;
  const guard = fleet.lastGuard;
  const policy = fleet.policy ?? {};
  const maxUsd = Number(policy.maxUsd ?? 5);
  const spent = Number(fleet.cycleSpentUsd ?? 0);
  const ratio = maxUsd > 0 ? Math.min(100, Math.round((spent / maxUsd) * 100)) : spent > 0 ? 100 : 0;

  byId('mode-badge').textContent = fleet.flyTokenConfigured ? 'TOKEN PRESENT (RO)' : 'DRY-RUN';
  byId('kpi-active').textContent = `${fleet.summary.activeCount} / ${fleet.summary.totalInstances}`;
  byId('kpi-burn').textContent = `${fmtUsd(fleet.summary.hourlyBurnUsd, 4)}/h`;
  byId('kpi-active-sub').textContent = `${fleet.summary.sleepingCount} asleep/stopped • scale-to-zero`;

  byId('kpi-spend').textContent = fmtUsd(spent, 2);
  byId('kpi-cap').textContent = `/ ${fmtUsd(maxUsd, 2)} cap`;
  const meter = byId('budget-progress');
  meter.value = ratio;
  meter.className = ratio >= 100 ? 'meter meter-danger' : ratio >= 80 ? 'meter meter-warn' : 'meter';
  byId('kpi-budget-sub').textContent = `${ratio}% of cycle cap used`;

  const capInput = byId('guard-max-input');
  if (document.activeElement !== capInput) {
    capInput.value = String(maxUsd);
  }

  byId('meta-idle-sec').textContent = `${policy.idleThresholdSeconds ?? 300}s`;

  if (guard) {
    byId('kpi-savings').textContent = fmtUsd(guard.metrics.savedMonthlyProjectedUsd, 2);
    const guardBadge = byId('kpi-guard-status');
    guardBadge.textContent = guard.status;
    guardBadge.className = statusPillClass(guard.status);
    byId('kpi-savings-sub').textContent = `${fmtUsd(guard.metrics.savedHourlyUsd, 4)}/h cut (${guard.metrics.actionsTriggered} action(s))`;
  }

  const tbody = byId('fleet-tbody');
  clearElement(tbody);
  const actionMap = new Map();
  if (guard?.actions) {
    for (const a of guard.actions) {
      actionMap.set(a.id, a.action);
    }
  }

  for (const inst of fleet.instances ?? []) {
    const tr = document.createElement('tr');

    const tdName = document.createElement('td');
    tdName.appendChild(createEl('div', 'inst-name', inst.name));
    tdName.appendChild(
      createEl('div', 'inst-kind', `${inst.kind} • ${inst.region}${inst.protected ? ' • protected' : ''}`),
    );
    tr.appendChild(tdName);

    const tdState = document.createElement('td');
    const isAwake = inst.state === 'awake' || inst.state === 'running';
    tdState.appendChild(createEl('span', isAwake ? 'pill state-awake' : 'pill state-sleeping', inst.state));
    tr.appendChild(tdState);

    tr.appendChild(createEl('td', 'mono', `${inst.vcpu}c / ${inst.ramMb}M`));
    tr.appendChild(createEl('td', 'mono', fmtIdle(inst.idleSeconds)));
    tr.appendChild(createEl('td', 'mono', isAwake ? fmtUsd(inst.hourlyUsd, 4) : '$0.0000'));
    tr.appendChild(createEl('td', 'mono', inst.connector ?? 'none'));

    const tdAct = document.createElement('td');
    const act = actionMap.get(inst.id) ?? inst.lastGuardAction ?? 'NOOP';
    tdAct.appendChild(createEl('span', actionClass(act), act));
    tr.appendChild(tdAct);

    tbody.appendChild(tr);
  }

  if (Array.isArray(fleet.events)) {
    const evList = byId('event-list');
    clearElement(evList);
    for (const ev of fleet.events.slice(0, 5)) {
      const li = document.createElement('li');
      if (ev.status === 'HARD_STOP') li.className = 'ev-danger';
      else if (ev.status === 'WARNING' || ev.status === 'SAVED_IDLE' || ev.status === 'THROTTLED') {
        li.className = 'ev-warn';
      }
      li.appendChild(createEl('span', 'event-msg', ev.message));
      li.appendChild(createEl('span', 'event-time', fmtTime(ev.at)));
      evList.appendChild(li);
    }
  }
}

function renderDiff(diff) {
  if (!diff) return;
  byId('kpi-drift').textContent = `${diff.driftScore} / 100`;
  const sev = byId('kpi-severity');
  sev.textContent = diff.severity;
  sev.className = statusPillClass(diff.severity);
  byId('kpi-drift-sub').textContent = `${diff.summary.findingsCount} finding(s) • secrets exposed: NO`;
  byId('diff-pair').textContent = `${diff.baseId} -> ${diff.targetId}`;

  const summaryEl = byId('diff-summary');
  clearElement(summaryEl);
  const chips = [
    ['Files', `+${diff.summary.filesAdded} ~${diff.summary.filesModified} -${diff.summary.filesRemoved}`],
    ['Ports', `+${diff.summary.portsOpened} ~${diff.summary.portsExposureChanged} -${diff.summary.portsClosed}`],
    ['Env Keys', `+${diff.summary.envAdded} ~${diff.summary.envChanged} -${diff.summary.envRemoved}`],
    ['Connectors', `+${diff.summary.connectorsAdded} -${diff.summary.connectorsRemoved}`],
  ];
  for (const [label, val] of chips) {
    const chip = createEl('div', 'diff-chip');
    chip.appendChild(createEl('span', 'diff-chip-label', label));
    chip.appendChild(createEl('span', 'diff-chip-val', val));
    summaryEl.appendChild(chip);
  }

  const findingsEl = byId('diff-findings');
  clearElement(findingsEl);
  const items = diff.findings ?? [];
  if (items.length === 0) {
    findingsEl.appendChild(createEl('li', '', 'No security drift detected.'));
  } else {
    for (const f of items.slice(0, 4)) {
      const li = document.createElement('li');
      li.appendChild(createEl('span', statusPillClass(f.severity), f.severity));
      li.appendChild(createEl('span', '', f.message));
      findingsEl.appendChild(li);
    }
  }

  const envEl = byId('diff-env');
  clearElement(envEl);
  const envEntries = [];
  for (const added of diff.env?.added ?? []) {
    envEntries.push([`+ ${added.key}`, added.sensitive ? 'REDACTED' : added.fingerprint]);
  }
  for (const changed of diff.env?.changed ?? []) {
    envEntries.push([`~ ${changed.key}`, changed.sensitive ? 'ROTATED [REDACTED]' : changed.toFingerprint]);
  }
  if (envEntries.length === 0) {
    envEl.appendChild(createEl('li', '', 'No env key drift.'));
  } else {
    for (const [left, right] of envEntries.slice(0, 4)) {
      const li = document.createElement('li');
      li.appendChild(createEl('span', '', left));
      li.appendChild(createEl('span', 'kpi-delta', right));
      envEl.appendChild(li);
    }
  }
}

function renderPlan(plan) {
  if (!plan) return;
  const verdictEl = byId('plan-verdict');
  verdictEl.textContent = plan.budget.verdict;
  verdictEl.className = statusPillClass(plan.budget.verdict);
  byId('plan-total').textContent = fmtUsd(plan.totalEstimatedUsd, 2);
  byId('plan-baseline').textContent = fmtUsd(plan.alwaysOnBaselineUsd, 2);
  byId('plan-save').textContent = `${plan.savingsPercent}%`;
  byId('plan-safe').textContent = `${plan.budget.maxSafeInstances} inst`;
  byId('plan-action').textContent = plan.recommendedAction;
}

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  return data;
}

async function computePlanFromForm() {
  const payload = {
    mode: byId('plan-mode').value,
    instances: Number(byId('plan-instances').value),
    activeHoursPerDay: Number(byId('plan-hours').value),
    storageGb: Number(byId('plan-storage').value),
    maxUsd: Number(byId('plan-max-usd').value),
    days: 30,
  };
  try {
    const plan = await postJson('/api/plan', payload);
    renderPlan(plan);
  } catch (err) {
    byId('plan-action').textContent = `Planner error: ${err.message}`;
  }
}

function connectSse() {
  const badge = byId('sse-badge');
  const source = new EventSource('/api/stream');
  source.addEventListener('open', () => {
    badge.textContent = 'SSE: Live';
    badge.className = 'pill pill-sse-live';
  });
  source.addEventListener('fleet', (event) => {
    try {
      renderFleet(JSON.parse(event.data));
    } catch {
      /* ignore malformed frame */
    }
  });
  source.addEventListener('guard', (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.fleet) renderFleet(payload.fleet);
    } catch {
      /* ignore malformed frame */
    }
  });
  source.addEventListener('snapshot', (event) => {
    try {
      renderDiff(JSON.parse(event.data));
    } catch {
      /* ignore malformed frame */
    }
  });
  source.addEventListener('connector', (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.result) renderConnectorResult(payload.result);
      if (payload.fleet) renderFleet(payload.fleet);
    } catch {
      /* ignore malformed frame */
    }
  });
  source.addEventListener('error', () => {
    badge.textContent = 'SSE: Reconnecting';
    badge.className = 'pill pill-warn';
  });
}

function renderConnectorResult(result) {
  if (!result) return;
  const badge = byId('conn-badge');
  badge.textContent = result.mode === 'live-gateway' ? 'LIVE • ZERO-SECRET' : 'ZERO-SECRET';
  badge.className = result.ok ? 'pill pill-ok' : 'pill pill-danger';
  byId('conn-output').textContent =
    `[${result.mode}] ${result.method} ${result.gatewayUrl} -> HTTP ${result.statusCode}`;
}

function showUiError(message) {
  byId('conn-output').textContent = `Action error: ${message}`;
}

async function bootstrap() {
  const [fleetRes, diffRes, connRes] = await Promise.all([
    fetch('/api/fleet'),
    fetch('/api/snapshots/diff'),
    fetch('/api/connectors'),
  ]);
  if (fleetRes.ok) renderFleet(await fleetRes.json());
  if (diffRes.ok) renderDiff(await diffRes.json());
  if (connRes.ok) {
    const connMeta = await connRes.json();
    if (connMeta.runtime?.recommendedGateway) {
      byId('conn-gateway').value = connMeta.runtime.recommendedGateway;
    }
    if (connMeta.liveByDefault) {
      byId('conn-badge').textContent = 'LIVE • ZERO-SECRET';
    }
    if (Array.isArray(connMeta.recent) && connMeta.recent[0]) {
      renderConnectorResult(connMeta.recent[0]);
    }
  }
  await computePlanFromForm();
  connectSse();

  byId('planner-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    await computePlanFromForm();
  });

  byId('btn-guard').addEventListener('click', async () => {
    try {
      const maxUsd = Number(byId('guard-max-input').value);
      const data = await postJson('/api/guard/evaluate', { maxUsd, apply: true });
      renderFleet(data.fleet);
    } catch (err) {
      showUiError(err.message);
    }
  });

  byId('btn-tick').addEventListener('click', async () => {
    try {
      const fleet = await postJson('/api/fleet/tick', { deltaSeconds: 60 });
      renderFleet(fleet);
    } catch (err) {
      showUiError(err.message);
    }
  });

  byId('btn-reset').addEventListener('click', async () => {
    try {
      const fleet = await postJson('/api/guard/reset', {});
      renderFleet(fleet);
    } catch (err) {
      showUiError(err.message);
    }
  });

  byId('btn-connector').addEventListener('click', async () => {
    try {
      const provider = byId('conn-provider').value;
      const gateway = byId('conn-gateway').value;
      const connectionId = byId('conn-connection-id').value.trim();
      const payload = { provider, gateway };
      if (connectionId) payload.connectionId = connectionId;
      const data = await postJson('/api/connector/invoke', payload);
      if (data.result) renderConnectorResult(data.result);
      if (data.fleet) renderFleet(data.fleet);
    } catch (err) {
      const badge = byId('conn-badge');
      badge.textContent = 'ERROR';
      badge.className = 'pill pill-danger';
      showUiError(err.message);
    }
  });
}

bootstrap().catch((err) => {
  byId('plan-action').textContent = `Dashboard initialization failed: ${err.message}`;
});
