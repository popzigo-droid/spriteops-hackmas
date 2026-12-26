import {
  DAYS_PER_MONTH,
  HOURS_PER_MONTH,
  MACHINES_PRESETS,
  MACHINES_STORAGE_RATES,
  SPRITES_RATES,
} from './constants.mjs';

function roundUsd(value) {
  return Math.round(value * 10000) / 10000;
}

function asFiniteNumber(value, fallback, label, min = 0) {
  const num = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(num) || num < min) {
    throw new RangeError(`Invalid ${label}: expected a finite number >= ${min}.`);
  }
  return num;
}

export function validatePlanConfig(input = {}) {
  const mode = input.mode ? String(input.mode).toLowerCase() : 'sprites';
  if (mode !== 'sprites' && mode !== 'machines') {
    throw new RangeError(`Invalid mode "${mode}": expected "sprites" or "machines".`);
  }

  const instances = Math.floor(asFiniteNumber(input.instances, 1, 'instances', 1));
  const vcpu = asFiniteNumber(input.vcpu, 1, 'vcpu', 0.25);
  const ramMb = asFiniteNumber(input.ramMb, mode === 'sprites' ? 512 : 256, 'ramMb', 128);
  const activeHoursPerDay = asFiniteNumber(input.activeHoursPerDay, 2, 'activeHoursPerDay', 0);
  if (activeHoursPerDay > 24) {
    throw new RangeError('Invalid activeHoursPerDay: expected a value between 0 and 24.');
  }

  const storageGb = asFiniteNumber(input.storageGb, mode === 'sprites' ? 2 : 1, 'storageGb', 0);
  const volumeGb = asFiniteNumber(input.volumeGb, 0, 'volumeGb', 0);
  const dedicatedIpv4Count = Math.floor(
    asFiniteNumber(input.dedicatedIpv4Count, 0, 'dedicatedIpv4Count', 0),
  );
  const maxUsd = asFiniteNumber(input.maxUsd, 5, 'maxUsd', 0);
  const days = asFiniteNumber(input.days, DAYS_PER_MONTH, 'days', 1);
  if (days > 366) {
    throw new RangeError('Invalid days: expected a value between 1 and 366.');
  }

  const preset = input.preset ? String(input.preset) : 'shared-cpu-1x-256mb';
  if (mode === 'machines' && !Object.hasOwn(MACHINES_PRESETS, preset)) {
    throw new RangeError(
      `Unknown machines preset "${preset}". Supported: ${Object.keys(MACHINES_PRESETS).join(', ')}.`,
    );
  }

  return {
    mode,
    preset,
    instances,
    vcpu,
    ramMb,
    activeHoursPerDay,
    storageGb,
    volumeGb,
    dedicatedIpv4Count,
    maxUsd,
    days,
  };
}

export function calculateFleetPlan(rawInput = {}) {
  const cfg = validatePlanConfig(rawInput);
  const ramGb = cfg.ramMb / 1024;
  const activeRatio = cfg.activeHoursPerDay / 24;
  const inactiveRatio = 1 - activeRatio;
  const activeHoursPerInstance = cfg.activeHoursPerDay * cfg.days;
  const totalPeriodHours = cfg.days * 24;
  const monthFactor = cfg.days / DAYS_PER_MONTH;

  let hourlyComputePerInstance = 0;
  let storagePerInstance = 0;
  let sharedNetworkUsd = 0;
  let alwaysOnPerInstance = 0;
  let presetLabel = null;

  if (cfg.mode === 'sprites') {
    hourlyComputePerInstance =
      cfg.vcpu * SPRITES_RATES.cpuPerHourUsd + ramGb * SPRITES_RATES.ramGbPerHourUsd;
    const effectiveStorageRate =
      activeRatio * SPRITES_RATES.hotStorageGbMonthUsd +
      inactiveRatio * SPRITES_RATES.coldStorageGbMonthUsd;
    storagePerInstance = cfg.storageGb * effectiveStorageRate * monthFactor;
    alwaysOnPerInstance =
      hourlyComputePerInstance * totalPeriodHours +
      cfg.storageGb * SPRITES_RATES.hotStorageGbMonthUsd * monthFactor;
  } else {
    const spec = MACHINES_PRESETS[cfg.preset];
    presetLabel = spec.label;
    hourlyComputePerInstance = spec.hourlyUsd;
    const stoppedStorageUsd =
      cfg.storageGb * MACHINES_STORAGE_RATES.stoppedRootfsGbMonthUsd * inactiveRatio * monthFactor;
    const volumeUsd = cfg.volumeGb * MACHINES_STORAGE_RATES.volumeGbMonthUsd * monthFactor;
    storagePerInstance = stoppedStorageUsd + volumeUsd;
    sharedNetworkUsd = cfg.dedicatedIpv4Count * MACHINES_STORAGE_RATES.dedicatedIpv4MonthUsd * monthFactor;
    alwaysOnPerInstance =
      hourlyComputePerInstance * totalPeriodHours +
      cfg.volumeGb * MACHINES_STORAGE_RATES.volumeGbMonthUsd * monthFactor;
  }

  const computePerInstanceUsd = hourlyComputePerInstance * activeHoursPerInstance;
  const computeUsd = computePerInstanceUsd * cfg.instances;
  const storageUsd = storagePerInstance * cfg.instances;
  const totalEstimatedUsd = computeUsd + storageUsd + sharedNetworkUsd;
  const alwaysOnTotalUsd = alwaysOnPerInstance * cfg.instances + sharedNetworkUsd;
  const scaleToZeroSavingsUsd = Math.max(0, alwaysOnTotalUsd - totalEstimatedUsd);
  const savingsPercent =
    alwaysOnTotalUsd > 0 ? Math.round((scaleToZeroSavingsUsd / alwaysOnTotalUsd) * 1000) / 10 : 0;

  const fixedUsd = storageUsd + sharedNetworkUsd;
  const overBudget = totalEstimatedUsd > cfg.maxUsd + 1e-9;
  const budgetRemainingUsd = cfg.maxUsd - totalEstimatedUsd;

  let maxActiveHoursPerInstance = activeHoursPerInstance;
  let maxSafeInstances = cfg.instances;

  if (overBudget) {
    const availableForCompute = Math.max(0, cfg.maxUsd - fixedUsd);
    const totalHourlyRate = hourlyComputePerInstance * cfg.instances;
    maxActiveHoursPerInstance = totalHourlyRate > 0 ? availableForCompute / totalHourlyRate : 0;
    const perInstanceBudget = computePerInstanceUsd + storagePerInstance;
    const availableForInstances = Math.max(0, cfg.maxUsd - sharedNetworkUsd);
    maxSafeInstances =
      perInstanceBudget > 0 ? Math.floor(availableForInstances / perInstanceBudget) : 0;
  }

  const utilizationPercent =
    cfg.maxUsd > 0 ? Math.min(999, Math.round((totalEstimatedUsd / cfg.maxUsd) * 1000) / 10) : totalEstimatedUsd > 0 ? 100 : 0;

  const verdict = overBudget ? 'BLOCKED_OVER_BUDGET' : 'ALLOWED';
  const recommendedAction = overBudget
    ? cfg.maxUsd === 0
      ? 'Keep all workloads in local dry-run mode (maxUsd is $0.00).'
      : `Reduce fleet to <= ${maxSafeInstances} instance(s) or cap active runtime at ${roundUsd(maxActiveHoursPerInstance / cfg.days)} h/day per instance.`
    : 'Plan fits inside the hard budget cap. Scale-to-zero / auto-stop enabled.';

  return {
    config: cfg,
    presetLabel,
    pricingReferenceNote:
      'Estimates use public reference rates (Dec 2026). Confirm live billing in Fly.io before production runs.',
    hoursPerMonthBasis: HOURS_PER_MONTH,
    activeHoursPerInstance: roundUsd(activeHoursPerInstance),
    hourlyBurnAllAwakeUsd: roundUsd(hourlyComputePerInstance * cfg.instances),
    breakdown: {
      computeUsd: roundUsd(computeUsd),
      storageUsd: roundUsd(storageUsd),
      networkUsd: roundUsd(sharedNetworkUsd),
    },
    totalEstimatedUsd: roundUsd(totalEstimatedUsd),
    alwaysOnBaselineUsd: roundUsd(alwaysOnTotalUsd),
    scaleToZeroSavingsUsd: roundUsd(scaleToZeroSavingsUsd),
    savingsPercent,
    budget: {
      maxUsd: roundUsd(cfg.maxUsd),
      remainingUsd: roundUsd(budgetRemainingUsd),
      utilizationPercent,
      allowed: !overBudget,
      verdict,
      maxSafeInstances,
      maxActiveHoursPerDay: roundUsd(maxActiveHoursPerInstance / cfg.days),
    },
    recommendedAction,
  };
}

export function formatPlanText(plan) {
  const lines = [
    `SpriteOps Fleet Plan (${plan.config.mode.toUpperCase()})`,
    `Verdict: ${plan.budget.verdict} | Cap: $${plan.budget.maxUsd.toFixed(2)} | Est: $${plan.totalEstimatedUsd.toFixed(4)} (${plan.config.days}d)`,
    `Fleet: ${plan.config.instances}x ${plan.presetLabel ?? `${plan.config.vcpu} vCPU / ${plan.config.ramMb} MB`} | ${plan.config.activeHoursPerDay} h/day active | ${plan.config.storageGb} GB storage`,
    `Breakdown: compute=$${plan.breakdown.computeUsd.toFixed(4)} storage=$${plan.breakdown.storageUsd.toFixed(4)} network=$${plan.breakdown.networkUsd.toFixed(4)}`,
    `Scale-to-zero savings vs 24/7: $${plan.scaleToZeroSavingsUsd.toFixed(4)} (${plan.savingsPercent}%)`,
    `All-awake burn rate: $${plan.hourlyBurnAllAwakeUsd.toFixed(4)}/h`,
    `Action: ${plan.recommendedAction}`,
    `Note: ${plan.pricingReferenceNote}`,
  ];
  return lines.join('\n');
}
