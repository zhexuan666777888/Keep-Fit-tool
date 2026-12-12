// Speed bands (mph) and METs from the 2024 Adult Compendium of Physical Activities.
// https://pacompendium.com/running/
const RUNNING_MET_BANDS = [
  [2.6, 3.7, 3.3],
  [4, 4.2, 6.5],
  [4.3, 4.8, 7.8],
  [5, 5.2, 8.5],
  [5.5, 5.8, 9],
  [6, 6.3, 9.3],
  [6.7, 6.7, 10.5],
  [7, 7, 11],
  [7.5, 7.5, 11.8],
  [8, 8, 12],
  [8.6, 8.6, 12.5],
  [9, 9, 13],
  [9.3, 10, 14.8],
  [11, 11, 16.8],
  [12, 12, 18.5],
  [13, 13, 19.8],
  [14, 14, 23],
];

export function estimateRunningEnergy(paceSecondsPerKm, durationSeconds, weightKg) {
  if (![paceSecondsPerKm, durationSeconds, weightKg].every(value => Number.isFinite(value) && value > 0)) {
    return null;
  }

  const speedMph = 3600 / (paceSecondsPerKm * 1.609344);
  const bandIndex = RUNNING_MET_BANDS.findIndex(([, upperSpeed]) => speedMph <= upperSpeed);
  if (bandIndex < 0 || speedMph < RUNNING_MET_BANDS[0][0]) return null;

  const [lowerSpeed, , bandMet] = RUNNING_MET_BANDS[bandIndex];
  let met = bandMet;
  if (speedMph < lowerSpeed) {
    const [, previousSpeed, previousMet] = RUNNING_MET_BANDS[bandIndex - 1];
    const fraction = (speedMph - previousSpeed) / (lowerSpeed - previousSpeed);
    met = previousMet + fraction * (bandMet - previousMet);
  }

  // One standard MET is 3.5 mL O₂/kg/min. Approximate energy at 5 kcal/L O₂.
  const restingCalories = 3.5 * weightKg * (durationSeconds / 60) * 5 / 1000;
  return {
    met: Math.round(met * 10) / 10,
    activeCalories: Math.round((met - 1) * restingCalories),
    totalCalories: Math.round(met * restingCalories),
  };
}
