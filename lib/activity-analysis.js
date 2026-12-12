const MAX_INTERVAL_SECONDS = 60;
const MAX_SPEED_MPS = 45;
const KILOMETRE_CM = 100000;
const TIMER_STOPS = new Set(['stop', 'stopAll', 'stopDisable', 'stopDisableAll']);
const HEART_RATE_LIMITS = [120, 140, 160, 180, null];

function inRange(value, minimum, maximum) {
  return Number.isFinite(value) && value >= minimum && value <= maximum ? value : null;
}

export function recordMeasurements(record) {
  return {
    distanceMeters: inRange(record.distance, 0, 0xfffffffe / 100),
    altitudeMeters: inRange(record.enhancedAltitude, -500, 9000) ?? inRange(record.altitude, -500, 9000),
    speedMps: inRange(record.enhancedSpeed, 0, MAX_SPEED_MPS) ?? inRange(record.speed, 0, MAX_SPEED_MPS),
  };
}

function timerContinuity(events, sessions) {
  const changes = events.filter(event => event.event === 'timer' && Number.isInteger(event.timestamp)
    && (event.eventType === 'start' || TIMER_STOPS.has(event.eventType)));
  const starts = sessions.map(session => session.startTime).filter(Number.isInteger).sort((left, right) => left - right);
  for (const timestamp of starts.slice(1)) changes.push({ timestamp, eventType: 'boundary' });
  changes.sort((left, right) => left.timestamp - right.timestamp);
  let next = 0;
  let running = true;
  return (from, to) => {
    let interrupted = false;
    while (next < changes.length && changes[next].timestamp <= to) {
      const { timestamp, eventType } = changes[next++];
      if (timestamp > from && (timestamp < to || eventType === 'boundary' || eventType === 'start')) {
        interrupted = true;
      }
      if (timestamp > from && !running) interrupted = true;
      if (eventType !== 'boundary') running = eventType === 'start';
      if (timestamp === to && TIMER_STOPS.has(eventType)) return !interrupted;
    }
    return running && !interrupted;
  };
}

function splitAccumulator() {
  const splits = [];
  let segment = 1;
  let distanceCm = 0;
  let duration = 0;

  function finish() {
    if (distanceCm > 0) {
      splits.push({
        segment, distanceMeters: distanceCm / 100, durationSeconds: duration,
        paceSecondsPerKm: duration * KILOMETRE_CM / distanceCm,
      });
    }
    distanceCm = 0;
    duration = 0;
  }

  function append(deltaCm, seconds) {
    let remaining = deltaCm;
    let remainingSeconds = seconds;
    while (distanceCm + remaining >= KILOMETRE_CM) {
      const portion = KILOMETRE_CM - distanceCm;
      const portionSeconds = seconds * portion / deltaCm;
      duration += portionSeconds;
      distanceCm += portion;
      finish();
      remaining -= portion;
      remainingSeconds -= portionSeconds;
    }
    distanceCm += remaining;
    duration += remainingSeconds;
  }

  function interrupt() {
    finish();
    if (splits.at(-1)?.segment === segment) segment++;
  }

  return { splits, append, interrupt, finish };
}

function positionJump(previous, sample, seconds) {
  const latitude = (sample.lat - previous.lat) * 111320;
  const longitude = (sample.lng - previous.lng) * 111320 * Math.cos(sample.lat * Math.PI / 180);
  return Math.hypot(latitude, longitude) > Math.max(100, MAX_SPEED_MPS * seconds);
}

export function analyzeActivity(records, selected, events, sessions) {
  if (!records.length) return null;
  const timerRunning = timerContinuity(events, sessions);
  const split = splitAccumulator();
  const heartRate = { seconds: 0, bins: HEART_RATE_LIMITS.map(upperBpm => ({ upperBpm, seconds: 0 })) };
  const elevation = { minimumMeters: null, maximumMeters: null, ascentMeters: null, descentMeters: null };
  const trend = [];
  const breaks = new Set();
  const start = records[0].timeSeconds;
  let previous = null;
  let previousSpeed = null;
  let distanceCm = 0;
  let durationSeconds = 0;
  let observedSeconds = 0;
  let interruptions = 0;

  for (const sample of records) {
    const { timeSeconds, altitudeMeters } = sample;
    let speedMps = sample.speedMps;
    if (altitudeMeters !== null) {
      elevation.minimumMeters = Math.min(elevation.minimumMeters ?? altitudeMeters, altitudeMeters);
      elevation.maximumMeters = Math.max(elevation.maximumMeters ?? altitudeMeters, altitudeMeters);
    }
    if (previous) {
      const seconds = timeSeconds - previous.timeSeconds;
      const deltaCm = sample.distanceMeters === null || previous.distanceMeters === null
        ? null : Math.round((sample.distanceMeters - previous.distanceMeters) * 100);
      const connected = timerRunning(previous.timeSeconds, timeSeconds)
        && sample.recordIndex === previous.recordIndex + 1 && seconds > 0 && seconds <= MAX_INTERVAL_SECONDS
        && (deltaCm === null || (deltaCm >= 0 && deltaCm <= MAX_SPEED_MPS * seconds * 100));
      if (connected) observedSeconds += seconds;
      if (connected && deltaCm !== null) {
        durationSeconds += seconds;
        distanceCm += deltaCm;
        split.append(deltaCm, seconds);
        speedMps ??= deltaCm / (100 * seconds);
      } else {
        if (!connected || previous.distanceMeters !== null) interruptions++;
        split.interrupt();
      }
      if (connected && previous.heartRate !== null && sample.heartRate !== null) {
        const bin = heartRate.bins.find(bin => bin.upperBpm === null || previous.heartRate < bin.upperBpm);
        bin.seconds += seconds;
        heartRate.seconds += seconds;
      } else {
        breaks.add('heartRate');
      }
      if (connected && previous.altitudeMeters !== null && altitudeMeters !== null) {
        const change = altitudeMeters - previous.altitudeMeters;
        elevation.ascentMeters = (elevation.ascentMeters ?? 0) + Math.max(0, change);
        elevation.descentMeters = (elevation.descentMeters ?? 0) + Math.max(0, -change);
      } else {
        breaks.add('altitude');
      }
      if (!connected || previous.lat === null || sample.lat === null || positionJump(previous, sample, seconds)) {
        breaks.add('position');
      }
      if (!connected || speedMps === null || previousSpeed === null) breaks.add('speed');
      if (!connected || !speedMps || !previousSpeed) breaks.add('pace');
    }
    if (selected[trend.length] === sample) {
      trend.push({ timeSeconds: timeSeconds - start, speedMps, altitudeMeters, breaks: [...breaks] });
      breaks.clear();
    }
    previous = sample;
    previousSpeed = speedMps;
  }
  split.finish();
  if (elevation.ascentMeters !== null) {
    elevation.ascentMeters = Math.round(elevation.ascentMeters * 100) / 100;
    elevation.descentMeters = Math.round(elevation.descentMeters * 100) / 100;
  }
  return {
    distanceMeters: durationSeconds > 0 ? distanceCm / 100 : null,
    durationSeconds: durationSeconds || observedSeconds || null,
    interruptions, splits: split.splits, heartRate, elevation, trend,
  };
}
