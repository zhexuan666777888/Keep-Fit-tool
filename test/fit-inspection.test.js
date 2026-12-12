import assert from 'node:assert/strict';
import test from 'node:test';
import { CrcCalculator, Encoder, Profile } from '@garmin/fitsdk';
import { inspectFit } from '../lib/fit-inspection.js';

const { ACTIVITY, FILE_ID, HR, LAP, RECORD, SESSION } = Profile.MesgNum;
const start = Date.parse('2024-04-19T00:00:00Z');
const timestamp = seconds => new Date(start + seconds * 1000);

function encode(messages) {
  const encoder = new Encoder();
  for (const [messageNumber, fields] of messages) {
    encoder.onMesg(messageNumber, fields);
  }
  return Buffer.from(encoder.close());
}

function updateFileCrc(buffer) {
  const crcOffset = buffer.length - 2;
  buffer.writeUInt16LE(CrcCalculator.calculateCRC(buffer, 0, crcOffset), crcOffset);
}

test('reads device heart-rate messages stored outside the activity records', () => {
  const result = inspectFit(encode([
    [FILE_ID, { type: 'activity' }],
    [RECORD, { timestamp: timestamp(0) }],
    [RECORD, { timestamp: timestamp(1) }],
    [HR, { timestamp: timestamp(0), eventTimestamp: [100], filteredBpm: [133] }],
    [HR, { eventTimestamp: [100.25, 100.5, 100.75, 101, 101.25], filteredBpm: [133, 133, 133, 133, 133] }],
  ]));
  assert.equal(result.decode, 'passed');
  assert.equal(result.hasCoordinates, false);
  assert.deepEqual(result.samples.map(sample => sample.heartRate), [133, 133]);
});

test('non-FIT inputs have unavailable checks and no decoded data', () => {
  for (const input of [Buffer.alloc(0), Buffer.from('<gpx version="1.1"/>')]) {
    const result = inspectFit(input);
    assert.equal(result.isFit, false);
    assert.equal(result.integrity, 'unavailable');
    assert.equal(result.decode, 'unavailable');
    assert.equal(result.decodeErrorCount, 0);
    assert.equal(result.fileType, null);
    assert.equal(result.summary.distanceMeters, null);
    assert.equal(result.summaryComplete, false);
    assert.deepEqual(result.samples, []);
  }
});

test('inspects a complete activity without changing the supplied buffer', () => {
  const original = encode([
    [FILE_ID, { type: 'activity' }],
    [RECORD, { timestamp: timestamp(60), heartRate: 180, positionLat: 2 ** 28, positionLong: 2 ** 29 }],
    [RECORD, { timestamp: timestamp(0), heartRate: 101 }],
    [RECORD, { timestamp: timestamp(10), heartRate: 130, positionLat: 0, positionLong: -(2 ** 29) }],
    [LAP, { totalDistance: 999, totalTimerTime: 95, totalCalories: 100 }],
    [SESSION, { totalDistance: 307.25, totalTimerTime: 47.75, totalElapsedTime: 60, totalCalories: 25,
      avgHeartRate: 147, maxHeartRate: 190 }],
    [ACTIVITY, { totalTimerTime: 98, numSessions: 1 }],
  ]);
  const input = Buffer.concat([Buffer.from('prefix'), original, Buffer.from('suffix')]).subarray(6, -6);
  const result = inspectFit(input);

  assert.deepEqual(input, original);
  assert.equal(result.isFit, true);
  assert.equal(result.integrity, 'passed');
  assert.equal(result.decode, 'passed');
  assert.equal(result.decodeErrorCount, 0);
  assert.equal(result.fileType, 'activity');
  assert.equal(result.recordCount, 3);
  assert.equal(result.lapCount, 1);
  assert.equal(result.sessionCount, 1);
  assert.equal(result.activityCount, 1);
  assert.equal(result.summaryComplete, true);
  assert.deepEqual(result.summary, {
    distanceMeters: 307.25, timerSeconds: 47.75, elapsedSeconds: 60, calories: 25,
    averageHeartRate: 147, averageHeartRateSource: 'session', maxHeartRate: 190,
  });
  assert.equal(result.hasCoordinates, true);
  assert.equal(result.heartRateRecordCount, 3);
  assert.deepEqual(result.samples, [
    { timeSeconds: 0, heartRate: 101, lat: null, lng: null },
    { timeSeconds: 10, heartRate: 130, lat: 0, lng: -45 },
    { timeSeconds: 60, heartRate: 180, lat: 22.5, lng: 45 },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('combines all session totals, preserves zero, and leaves incomplete totals null', () => {
  const result = inspectFit(encode([
    [FILE_ID, { type: 'activity' }],
    [LAP, { totalDistance: 900, totalElapsedTime: 400 }],
    [SESSION, { totalDistance: 0, totalTimerTime: 20, totalElapsedTime: 22, totalCalories: 0,
      avgHeartRate: 100, maxHeartRate: 160 }],
    [SESSION, { totalDistance: 300.5, totalTimerTime: 60, totalCalories: 0,
      avgHeartRate: 140, maxHeartRate: 150 }],
    [ACTIVITY, { totalTimerTime: 85, numSessions: 2 }],
  ]));

  assert.equal(result.sessionCount, 2);
  assert.deepEqual(result.summary, {
    distanceMeters: 300.5, timerSeconds: 80, elapsedSeconds: null, calories: 0,
    averageHeartRate: 130, averageHeartRateSource: 'session', maxHeartRate: 160,
  });
  assert.equal(result.summaryComplete, true);
});

test('reports heart rate for a partial file with no usable GPS pairs', () => {
  const result = inspectFit(encode([
    [FILE_ID, { type: 'activity' }],
    [RECORD, { timestamp: timestamp(0), heartRate: 110, positionLat: 0 }],
    [RECORD, { timestamp: timestamp(10), heartRate: 0, positionLat: 2 ** 30 + 1, positionLong: 0 }],
    [RECORD, { heartRate: 140 }],
    [RECORD, { timestamp: timestamp(22), heartRate: 150, positionLat: 0, positionLong: 2 ** 31 - 1 }],
    [RECORD, { timestamp: timestamp(5), heartRate: 90 }],
    [RECORD, { timestamp: timestamp(36), heartRate: 255 }],
  ]));

  assert.equal(result.integrity, 'passed');
  assert.equal(result.decode, 'passed');
  assert.equal(result.hasCoordinates, false);
  assert.equal(result.summaryComplete, false);
  assert.equal(result.recordCount, 6);
  assert.equal(result.heartRateRecordCount, 4);
  assert.equal(result.summary.distanceMeters, null);
  assert.equal(result.summary.timerSeconds, null);
  assert.equal(result.summary.elapsedSeconds, null);
  assert.equal(result.summary.calories, null);
  assert.equal(result.summary.averageHeartRate, 122.5);
  assert.equal(result.summary.averageHeartRateSource, 'records');
  assert.equal(result.summary.maxHeartRate, 150);
  assert.deepEqual(result.samples, [
    { timeSeconds: 0, heartRate: 110, lat: null, lng: null },
    { timeSeconds: 5, heartRate: 90, lat: null, lng: null },
    { timeSeconds: 10, heartRate: null, lat: null, lng: null },
    { timeSeconds: 22, heartRate: 150, lat: null, lng: null },
    { timeSeconds: 36, heartRate: null, lat: null, lng: null },
  ]);
});

test('uses available Activity and Lap totals when the file has no sessions', () => {
  const result = inspectFit(encode([
    [FILE_ID, { type: 'activity' }],
    [LAP, { totalDistance: 0, totalTimerTime: 18, totalElapsedTime: 20, totalCalories: 0 }],
    [ACTIVITY, { totalTimerTime: 0 }],
  ]));

  assert.equal(result.summaryComplete, false);
  assert.deepEqual(result.summary, {
    distanceMeters: 0, timerSeconds: 0, elapsedSeconds: 20, calories: 0,
    averageHeartRate: null, averageHeartRateSource: null, maxHeartRate: null,
  });
});

test('accepts FIT containers for other file types without activity summaries', () => {
  const result = inspectFit(encode([[FILE_ID, { type: 'workout' }]]));

  assert.equal(result.isFit, true);
  assert.equal(result.integrity, 'passed');
  assert.equal(result.decode, 'passed');
  assert.equal(result.fileType, 'workout');
  assert.equal(result.summaryComplete, false);
  assert.equal(result.recordCount, 0);
  assert.deepEqual(result.samples, []);
});

test('reports torn and corrupt FIT files separately from non-FIT inputs', () => {
  const file = encode([[FILE_ID, { type: 'activity' }]]);
  const corrupted = Buffer.from(file);
  corrupted[corrupted.length - 1] ^= 1;

  for (const input of [corrupted, file.subarray(0, 12)]) {
    const result = inspectFit(input);
    assert.equal(result.isFit, true);
    assert.equal(result.integrity, 'failed');
    assert.equal(result.decode, 'failed');
    assert.ok(result.decodeErrorCount > 0);
  }
  assert.equal(inspectFit(corrupted).fileType, 'activity');
});

test('reports file integrity separately from decode', () => {
  const file = encode([[FILE_ID, { type: 'activity' }]]);
  const badHeaderCrc = Buffer.from(file);
  badHeaderCrc[12] ^= 1;
  updateFileCrc(badHeaderCrc);
  assert.equal(inspectFit(badHeaderCrc).integrity, 'failed');
  assert.equal(inspectFit(badHeaderCrc).decode, 'passed');

  const compressedTimestamp = Buffer.from(file);
  compressedTimestamp[compressedTimestamp[0]] |= 0x80;
  updateFileCrc(compressedTimestamp);
  const result = inspectFit(compressedTimestamp);
  assert.equal(result.integrity, 'passed');
  assert.equal(result.decode, 'failed');
  assert.equal(result.decodeErrorCount, 1);
});

test('checks integrity across every FIT segment and accounts for trailing bytes', () => {
  const first = encode([[FILE_ID, { type: 'activity' }], [RECORD, { timestamp: timestamp(0), heartRate: 100 }]]);
  const second = encode([[FILE_ID, { type: 'activity' }], [RECORD, { timestamp: timestamp(1), heartRate: 120 }]]);
  const chained = Buffer.concat([first, second]);
  const result = inspectFit(chained);
  assert.equal(result.integrity, 'passed');
  assert.equal(result.decode, 'passed');
  assert.equal(result.recordCount, 2);

  chained[chained.length - 1] ^= 1;
  assert.equal(inspectFit(chained).integrity, 'failed');
  assert.equal(inspectFit(Buffer.concat([first, Buffer.from('trailing')])).integrity, 'failed');
});

test('limits chart samples while retaining sparse coordinates, endpoints and heart rate extrema', () => {
  const recordCount = 1401;
  const messages = [[FILE_ID, { type: 'activity' }]];
  for (let i = 0; i < recordCount; i += 1) {
    const record = { timestamp: timestamp(i), heartRate: 120 };
    if (i === 27) record.heartRate = 65;
    if (i === 719) record.heartRate = 199;
    if ([63, 411, 903, 1327].includes(i)) {
      record.positionLat = 2 ** 29;
      record.positionLong = -(2 ** 30);
    }
    messages.push([RECORD, record]);
  }

  const result = inspectFit(encode(messages));
  assert.equal(result.recordCount, recordCount);
  assert.equal(result.heartRateRecordCount, recordCount);
  assert.equal(result.summary.maxHeartRate, 199);
  assert.equal(result.summary.averageHeartRate, ((recordCount - 2) * 120 + 65 + 199) / recordCount);
  assert.ok(result.samples.length <= 600);
  assert.equal(result.samples[0].timeSeconds, 0);
  assert.equal(result.samples.at(-1).timeSeconds, recordCount - 1);
  assert.ok(result.samples.some(sample => sample.heartRate === 65));
  assert.ok(result.samples.some(sample => sample.heartRate === 199));
  assert.deepEqual(result.samples.filter(sample => sample.lat === 45).map(sample => sample.timeSeconds), [63, 411, 903, 1327]);
});
