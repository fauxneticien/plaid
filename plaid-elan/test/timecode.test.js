import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatTime, parseTime } from '../src/timecode.js';

test('time code formats', () => {
  assert.equal(formatTime(3723.0456), '01:02:03.046');
  assert.equal(formatTime(61.04, 'pal'), '00:01:01:01');
  assert.equal(formatTime(60, 'ntsc'), '00:00:59;28'); // real frame 1798
  assert.equal(formatTime(1800 * 1.001 / 30, 'ntsc'), '00:01:00;02'); // frame 1800: numbers ;00 and ;01 skipped
  assert.equal(formatTime(600, 'ntsc'), '00:10:00;00'); // every tenth minute keeps its frame numbers
  assert.equal(formatTime(1.5, 'ms'), '1500');
});

test('typed times', () => {
  assert.equal(parseTime('01:02:03.5'), 3723.5);
  assert.equal(parseTime('2:03'), 123);
  assert.equal(parseTime('7.25'), 7.25);
  assert.equal(parseTime('1500', 'ms'), 1.5);
  assert.equal(parseTime('x'), null);
});
