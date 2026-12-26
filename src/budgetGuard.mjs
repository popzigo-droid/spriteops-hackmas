import { DEFAULT_POLICY, MACHINES_PRESETS, SPRITES_RATES } from './constants.mjs';

function roundUsd(value) {
  return Math.round(value * 10000) / 10000;
}

export function estimateInstanceHourlyUsd(instance) {
  if (!instance || typeof instance !== 'object') return 0;
  if (instance.kind === 'machine') {
    const preset = instance.preset && Object.hasOwn(MACHINES_PRESETS, instance.preset)
      ? MACHINES_PRESETS[instance.preset]
      : null;
    if (preset) return preset.hourlyUsd;
    const vcpu = Number(instance.vcpu ?? 1);
    const ramGb = Number(instance.ramMb ?? 256) / 1024;
    return vcpu * 0.002 + ramGb * 0.004;
  }
  const vcpu = Number(instance.vcpu ?? 1);
  const ramGb = Number(instance.ramMb ?? 512) / 1024;
  return vcpu * SPRITES_RATES.cpuPerHourUsd + ramGb * SPRITES_RATES.ramGbPerHourUsd;
}

function isBillableActive(state) {
  return state === 'awake' || state === 'running' || state === 'started';
}

function targetSleepState(instance) {
  return instance.kind === 'machine' ? 'stopped' : 'sleeping';
}

/**
 * Deterministic circuit-breaker for ephemeral micro-VM / Sprites fleets.
 * Never mutates input state or policy; returns an explicit nextState snapshot.
 */
export function evaluateBudgetGuard(fleetState, policyOverrides = {}) {
  const policy = {
    ...DEFAULT_POLICY,
    ...(fleetState?.policy ?? {}),
    ...policyOverrides,
  };

  const maxUsd = Number(policy.maxUsd);
  const maxHourlyUsd = Number(policy.maxHourlyUsd);
  const idleThresholdSeconds = Number(policy.idleThresholdSeconds);
  const softLimitRatio = Number(policy.softLimitRatio);
  const remainingDays = Number(policy.remainingDaysInCycle);
  const cycleSpentUsd = Number(fleetState?.cycleSpentUsd ?? 0);

  if (!Number.isFinite(maxUsd) || maxUsd < 0) {
    throw new RangeError('Budget policy maxUsd must be a finite number >= 0.');
  }
  if (!Number.isFinite(idleThresholdSeconds) || idleThresholdSeconds < 0) {
    throw new RangeError('Budget policy idleThresholdSeconds must be a finite number >= 0.');
  }
  if (!Number.isFinite(maxHourlyUsd) || maxHourlyUsd < 0) {
    throw new RangeError('Budget policy maxHourlyUsd must be a finite number >= 0.');
  }

  const instances = Array.isArray(fleetState?.instances) ? fleetState.instances : [];
  const activeBefore = instances.filter((i) => isBillableActive(i.state));
  const currentHourlyBurnUsd = activeBefore.reduce(
    (sum, inst) => sum + estimateInstanceHourlyUsd(inst),
    0,
  );
  const projectedMonthUsd = cycleSpentUsd + currentHourlyBurnUsd * 24 * Math.max(0, remainingDays);

  const hardBudgetBreach =
    (maxUsd === 0 && currentHourlyBurnUsd > 0) ||
    (maxUsd > 0 && cycleSpentUsd >= maxUsd - 1e-9);
  const softBudgetWarning =
    !hardBudgetBreach &&
    maxUsd > 0 &&
    (cycleSpentUsd >= maxUsd * softLimitRatio || projectedMonthUsd >= maxUsd);
  const hourlyBurnBreach = maxHourlyUsd > 0 && currentHourlyBurnUsd > maxHourlyUsd + 1e-9;

  const actions = [];
  const nextInstances = [];
  let savedHourlyUsd = 0;
  let runningHourlyAfter = 0;

  // Deterministic order: consider only instances that stay active after idle-sleep rules
  const eligibleAfterIdle = activeBefore.filter(
    (inst) => !(Number(inst.idleSeconds ?? 0) >= idleThresholdSeconds && !inst.protected),
  );
  const idleSavingsHourly = activeBefore
    .filter((inst) => Number(inst.idleSeconds ?? 0) >= idleThresholdSeconds && !inst.protected)
    .reduce((sum, inst) => sum + estimateInstanceHourlyUsd(inst), 0);

  const sortedIdsByBurn = [...eligibleAfterIdle]
    .sort((a, b) => estimateInstanceHourlyUsd(b) - estimateInstanceHourlyUsd(a) || a.id.localeCompare(b.id))
    .map((i) => i.id);

  let projectedBurnForThrottle = currentHourlyBurnUsd - idleSavingsHourly;
  const throttleTargets = new Set();
  if (!hardBudgetBreach && maxHourlyUsd > 0 && projectedBurnForThrottle > maxHourlyUsd + 1e-9) {
    for (const id of sortedIdsByBurn) {
      if (projectedBurnForThrottle <= maxHourlyUsd + 1e-9) break;
      const inst = instances.find((x) => x.id === id);
      if (!inst || inst.protected) continue;
      throttleTargets.add(id);
      projectedBurnForThrottle -= estimateInstanceHourlyUsd(inst);
    }
  }

  for (const inst of instances) {
    const clone = { ...inst };
    const hourlyUsd = estimateInstanceHourlyUsd(inst);
    let action = 'NOOP';
    let reason = 'Instance already asleep/stopped.';

    if (isBillableActive(inst.state)) {
      if (hardBudgetBreach) {
        if (inst.protected) {
          action = 'ALERT_PROTECTED_INSTANCE';
          reason = `Budget cap $${maxUsd.toFixed(2)} breached, manual approval required for protected instance.`;
        } else {
          action = 'STOP_BUDGET_BREACH';
          reason =
            maxUsd === 0
              ? 'Zero-cost budget cap ($0.00) forbids active billable runtime.'
              : `Cycle spend $${cycleSpentUsd.toFixed(2)} reached cap $${maxUsd.toFixed(2)}.`;
          clone.state = targetSleepState(inst);
          savedHourlyUsd += hourlyUsd;
        }
      } else if (Number(inst.idleSeconds ?? 0) >= idleThresholdSeconds && !inst.protected) {
        action = 'SLEEP_IDLE';
        reason = `Idle ${inst.idleSeconds}s >= threshold ${idleThresholdSeconds}s.`;
        clone.state = targetSleepState(inst);
        savedHourlyUsd += hourlyUsd;
      } else if (throttleTargets.has(inst.id)) {
        action = 'THROTTLE_HIGH_BURN';
        reason = `Hourly fleet burn $${currentHourlyBurnUsd.toFixed(4)}/h exceeded maxHourlyUsd $${maxHourlyUsd.toFixed(4)}/h.`;
        clone.state = targetSleepState(inst);
        savedHourlyUsd += hourlyUsd;
      } else {
        action = 'KEEP_ACTIVE';
        reason = inst.protected ? 'Protected control-plane instance.' : 'Active within idle and budget thresholds.';
      }
    }

    if (isBillableActive(clone.state)) {
      runningHourlyAfter += hourlyUsd;
    }

    clone.hourlyUsd = roundUsd(hourlyUsd);
    clone.lastGuardAction = action;
    clone.lastGuardReason = reason;
    nextInstances.push(clone);

    actions.push({
      id: inst.id,
      name: inst.name,
      kind: inst.kind,
      previousState: inst.state,
      nextState: clone.state,
      action,
      reason,
      hourlyUsd: roundUsd(hourlyUsd),
    });
  }

  const throttledCount = actions.filter((a) => a.action === 'THROTTLE_HIGH_BURN').length;
  let status = 'OK';
  if (hardBudgetBreach) status = 'HARD_STOP';
  else if (throttledCount > 0) status = 'THROTTLED';
  else if (savedHourlyUsd > 0) status = 'SAVED_IDLE';
  else if (softBudgetWarning) status = 'WARNING';

  const savedMonthlyProjectedUsd = savedHourlyUsd * 24 * Math.max(0, remainingDays);
  const actionsTriggered = actions.filter(
    (a) => a.action !== 'NOOP' && a.action !== 'KEEP_ACTIVE',
  ).length;

  return {
    evaluatedAt: new Date().toISOString(),
    status,
    hardStop: hardBudgetBreach,
    policy: {
      maxUsd: roundUsd(maxUsd),
      maxHourlyUsd: roundUsd(maxHourlyUsd),
      idleThresholdSeconds,
      softLimitRatio,
      remainingDaysInCycle: remainingDays,
    },
    metrics: {
      cycleSpentUsd: roundUsd(cycleSpentUsd),
      projectedMonthUsdBefore: roundUsd(projectedMonthUsd),
      projectedMonthUsdAfter: roundUsd(cycleSpentUsd + runningHourlyAfter * 24 * Math.max(0, remainingDays)),
      hourlyBurnBeforeUsd: roundUsd(currentHourlyBurnUsd),
      hourlyBurnAfterUsd: roundUsd(runningHourlyAfter),
      savedHourlyUsd: roundUsd(savedHourlyUsd),
      savedMonthlyProjectedUsd: roundUsd(savedMonthlyProjectedUsd),
      activeBefore: activeBefore.length,
      activeAfter: nextInstances.filter((i) => isBillableActive(i.state)).length,
      actionsTriggered,
    },
    actions,
    nextState: {
      ...fleetState,
      policy,
      instances: nextInstances,
    },
  };
}

export function advanceFleetIdle(fleetState, deltaSeconds = 60) {
  const step = Number(deltaSeconds);
  if (!Number.isFinite(step) || step <= 0) {
    throw new RangeError('deltaSeconds must be a finite number > 0.');
  }
  let addedSpend = 0;
  const instances = (fleetState.instances ?? []).map((inst) => {
    const active = isBillableActive(inst.state);
    if (active) {
      addedSpend += estimateInstanceHourlyUsd(inst) * (step / 3600);
    }
    return {
      ...inst,
      idleSeconds: active ? Number(inst.idleSeconds ?? 0) + step : Number(inst.idleSeconds ?? 0),
    };
  });

  return {
    ...fleetState,
    cycleSpentUsd: roundUsd(Number(fleetState.cycleSpentUsd ?? 0) + addedSpend),
    instances,
  };
}

export function formatGuardText(result) {
  const lines = [
    `SpriteOps Budget Guard: ${result.status} (hardStop=${result.hardStop})`,
    `Cycle Spend: $${result.metrics.cycleSpentUsd.toFixed(4)} / $${result.policy.maxUsd.toFixed(2)} | Burn: $${result.metrics.hourlyBurnBeforeUsd.toFixed(4)}/h -> $${result.metrics.hourlyBurnAfterUsd.toFixed(4)}/h`,
    `Savings: $${result.metrics.savedHourlyUsd.toFixed(4)}/h (~$${result.metrics.savedMonthlyProjectedUsd.toFixed(2)} remaining cycle)`,
    `Active Instances: ${result.metrics.activeBefore} -> ${result.metrics.activeAfter} | Actions Triggered: ${result.metrics.actionsTriggered}`,
  ];
  for (const a of result.actions) {
    lines.push(`  - ${a.name} (${a.kind}): ${a.previousState} -> ${a.nextState} [${a.action}] ${a.reason}`);
  }
  return lines.join('\n');
}
