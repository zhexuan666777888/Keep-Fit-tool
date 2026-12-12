import { Decoder, Profile, Stream } from '@garmin/fitsdk';
import { analyzeActivity, recordMeasurements } from './activity-analysis.js';

const MAX_SAMPLES = 600;
const SEMICIRCLE_TO_DEGREES = 180 / 2 ** 31;
const FIT_HEADER_LENGTHS = [12, 14];
const CRC_LENGTH = 2;

function hasFitHeader(buffer, offset = 0) {
  return buffer.length - offset >= FIT_HEADER_LENGTHS[0]
    && FIT_HEADER_LENGTHS.includes(buffer[offset])
    && buffer.toString('latin1', offset + 8, offset + 12) === '.FIT';
}

function checkFileIntegrity(buffer, decoder) {
  // The SDK's checkIntegrity() checks the first segment. Validate the entire chain.
  let offset = 0;
  while (offset < buffer.length) {
    if (!hasFitHeader(buffer, offset)) return false;
    const end = offset + buffer[offset] + buffer.readUInt32LE(offset + 4) + CRC_LENGTH;
    if (end > buffer.length) return false;

    const segmentDecoder = offset === 0 && end === buffer.length
      ? decoder
      : new Decoder(Stream.fromBuffer(buffer.subarray(offset, end)));
    if (!segmentDecoder.checkIntegrity()) return false;
    offset = end;
  }
  return true;
}

function sumTotals(messages, field) {
  if (messages.length === 0) return null;
  let total = 0;
  for (const message of messages) {
    const value = message[field];
    if (!Number.isFinite(value) || value < 0) return null;
    total += value;
  }
  return total;
}

function validHeartRate(value) {
  return Number.isInteger(value) && value > 0 && value < 255 ? value : null;
}

function averageSessionHeartRate(sessions) {
  if (sessions.length === 1) return validHeartRate(sessions[0].avgHeartRate);

  let weightedSum = 0;
  let totalDuration = 0;
  for (const session of sessions) {
    const duration = session.totalTimerTime;
    if (!Number.isFinite(duration) || duration < 0) return null;
    if (duration === 0) continue;

    const heartRate = validHeartRate(session.avgHeartRate);
    if (heartRate === null) return null;
    weightedSum += heartRate * duration;
    totalDuration += duration;
  }
  return totalDuration > 0 ? weightedSum / totalDuration : null;
}

function maximumSessionHeartRate(sessions) {
  if (sessions.length === 0) return null;
  let maximum = 0;
  for (const session of sessions) {
    const heartRate = validHeartRate(session.maxHeartRate);
    if (heartRate === null) return null;
    maximum = Math.max(maximum, heartRate);
  }
  return maximum;
}

function evenlySpacedIndices(total, limit) {
  const count = Math.min(total, limit);
  if (count <= 0) return [];
  if (count === 1) return [0];
  return Array.from({ length: count }, (unused, index) => Math.round(index * (total - 1) / (count - 1)));
}

function downsample(samples) {
  if (samples.length <= MAX_SAMPLES) return samples;

  const coordinateIndices = [];
  const heartRateIndices = [];
  const extrema = ['heartRate', 'altitudeMeters', 'speedMps'].map(field => ({ field, low: null, high: null }));
  for (const [index, sample] of samples.entries()) {
    if (sample.lat !== null) coordinateIndices.push(index);
    if (sample.heartRate !== null) heartRateIndices.push(index);
    for (const bounds of extrema) {
      const { field, low, high } = bounds;
      if (sample[field] === null) continue;
      if (low === null || sample[field] < samples[low][field]) bounds.low = index;
      if (high === null || sample[field] > samples[high][field]) bounds.high = index;
    }
  }

  const selected = new Set([0, samples.length - 1]);
  for (const { low, high } of extrema) {
    if (low === null) continue;
    selected.add(low);
    selected.add(high);
  }

  // Reserve space for sparse GPS and heart rate data before sampling the full timeline.
  const perSignalLimit = Math.floor(MAX_SAMPLES / 4);
  for (const index of evenlySpacedIndices(coordinateIndices.length, perSignalLimit)) {
    selected.add(coordinateIndices[index]);
  }
  for (const index of evenlySpacedIndices(heartRateIndices.length, perSignalLimit)) {
    selected.add(heartRateIndices[index]);
  }
  for (const index of evenlySpacedIndices(samples.length, MAX_SAMPLES - selected.size)) {
    selected.add(index);
  }
  return [...selected].sort((left, right) => left - right).map(index => samples[index]);
}

function inspectRecords(records, events, sessions, valid) {
  let heartRateRecordCount = 0;
  let heartRateSum = 0;
  let maxHeartRate = null;
  let hasCoordinates = false;
  const timedSamples = [];

  for (const [recordIndex, record] of records.entries()) {
    const heartRate = validHeartRate(record.heartRate);
    if (heartRate !== null) {
      heartRateRecordCount += 1;
      heartRateSum += heartRate;
      maxHeartRate = Math.max(maxHeartRate ?? 0, heartRate);
    }

    const { timestamp, positionLat, positionLong } = record;
    const hasPosition = Number.isInteger(positionLat) && Math.abs(positionLat) <= 2 ** 30
      && Number.isInteger(positionLong) && positionLong >= -(2 ** 31) && positionLong < 2 ** 31 - 1;
    hasCoordinates ||= hasPosition;

    if (Number.isInteger(timestamp) && timestamp >= 0 && timestamp < 0xffffffff) {
      timedSamples.push({
        recordIndex,
        timeSeconds: timestamp,
        heartRate,
        lat: hasPosition ? positionLat * SEMICIRCLE_TO_DEGREES : null,
        lng: hasPosition ? positionLong * SEMICIRCLE_TO_DEGREES : null,
        ...recordMeasurements(record),
      });
    }
  }

  timedSamples.sort((left, right) => left.timeSeconds - right.timeSeconds);
  const startTime = timedSamples[0]?.timeSeconds ?? 0;
  const selected = downsample(timedSamples);

  return {
    heartRateRecordCount,
    averageHeartRate: heartRateRecordCount === 0 ? null : heartRateSum / heartRateRecordCount,
    maxHeartRate,
    hasCoordinates,
    samples: selected.map(({ timeSeconds, heartRate, lat, lng }) => ({
      timeSeconds: timeSeconds - startTime, heartRate, lat, lng,
    })),
    analysis: valid ? analyzeActivity(timedSamples, selected, events, sessions) : null,
  };
}

function decodeActivity(decoder, buffer) {
  let overlappingFields = false;
  const decoded = decoder.read({
    convertDateTimesToDates: false,
    mesgDefinitionListener({ globalMessageNumber, fieldDefinitions }) {
      if (globalMessageNumber !== Profile.MesgNum.RECORD || overlappingFields) return;
      const fields = Profile.messages[globalMessageNumber].fields;
      const names = new Set(fieldDefinitions.map(field => fields[field.fieldDefinitionNumber]?.name));
      overlappingFields = (names.has('altitude') && names.has('enhancedAltitude'))
        || (names.has('speed') && names.has('enhancedSpeed'));
    },
  });
  if (overlappingFields && !decoded.errors.length) {
    const raw = new Decoder(Stream.fromBuffer(buffer)).read({
      convertDateTimesToDates: false, expandComponents: false, mergeHeartRates: false,
    });
    if (!raw.errors.length) {
      for (const [index, record] of raw.messages.recordMesgs.entries()) {
        const target = decoded.messages.recordMesgs[index];
        if (Number.isFinite(record.enhancedAltitude)) target.enhancedAltitude = record.enhancedAltitude;
        if (Number.isFinite(record.enhancedSpeed)) target.enhancedSpeed = record.enhancedSpeed;
      }
    }
  }
  return decoded;
}

export function inspectFit(buffer) {
  const isFit = Buffer.isBuffer(buffer) && hasFitHeader(buffer);
  let integrity = 'unavailable';
  let decode = 'unavailable';
  let decoded = { messages: {}, errors: [] };
  if (isFit) {
    const decoder = new Decoder(Stream.fromBuffer(buffer));
    integrity = checkFileIntegrity(buffer, decoder) ? 'passed' : 'failed';
    // Garmin's decoder also aligns separate HR messages with their activity records.
    decoded = decodeActivity(decoder, buffer);
    decode = decoded.errors.length === 0 ? 'passed' : 'failed';
  }

  const {
    fileIdMesgs = [], recordMesgs = [], lapMesgs = [], sessionMesgs = [], activityMesgs = [],
    eventMesgs = [], deviceInfoMesgs = [],
  } = decoded.messages;
  const fileType = fileIdMesgs.find(message => typeof message.type === 'string')?.type ?? null;
  const valid = integrity === 'passed' && decode === 'passed';
  const records = inspectRecords(recordMesgs, eventMesgs, sessionMesgs, valid);
  const encodedAverage = averageSessionHeartRate(sessionMesgs);
  // Only use lap totals when the file has no session summaries.
  const totals = sessionMesgs.length > 0 ? sessionMesgs : lapMesgs;
  const lapTimer = sessionMesgs.length === 0 ? sumTotals(lapMesgs, 'totalTimerTime') : null;

  return {
    isFit,
    isSimulated: valid && deviceInfoMesgs.some(device => device.productName === 'Fit Tool Simulator'),
    integrity,
    decode,
    decodeErrorCount: decoded.errors.length,
    fileType,
    recordCount: recordMesgs.length,
    lapCount: lapMesgs.length,
    sessionCount: sessionMesgs.length,
    activityCount: activityMesgs.length,
    summaryComplete: activityMesgs.length > 0 && sessionMesgs.length > 0 && lapMesgs.length > 0,
    summary: {
      distanceMeters: sumTotals(totals, 'totalDistance'),
      timerSeconds: sumTotals(sessionMesgs, 'totalTimerTime') ?? sumTotals(activityMesgs, 'totalTimerTime') ?? lapTimer,
      elapsedSeconds: sumTotals(totals, 'totalElapsedTime'),
      calories: sumTotals(totals, 'totalCalories'),
      averageHeartRate: encodedAverage ?? records.averageHeartRate,
      averageHeartRateSource: encodedAverage !== null ? 'session' : records.averageHeartRate !== null ? 'records' : null,
      maxHeartRate: maximumSessionHeartRate(sessionMesgs) ?? records.maxHeartRate,
    },
    heartRateRecordCount: records.heartRateRecordCount,
    hasCoordinates: records.hasCoordinates,
    samples: records.samples,
    analysis: records.analysis,
  };
}
