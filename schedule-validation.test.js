const test = require('node:test');
const assert = require('node:assert/strict');
const { getScheduleRouteReadiness, validateScheduleRawData } = require('./schedule-validation');

test('accepts a schedule with continuation rows and valid times', () => {
  const result = validateScheduleRawData([
    ['NỐT', 'ĐẦU A-B', 'GIỜ XE', '', 'LƯỢT'],
    ['1', 'Bến A', '', '5:00', '2'],
    ['', 'Bến B', '', '6:10', '']
  ]);
  assert.deepEqual(result, { valid: true, errors: [] });
});

test('rejects missing schedule headers and malformed times', () => {
  assert.equal(validateScheduleRawData([['1', 'Bến A', '5:00']]).valid, false);
  const result = validateScheduleRawData([
    ['XE', 'ĐẦU A-B', 'GIỜ XE', 'LƯỢT'],
    ['1', 'Bến A', '25:70', '1']
  ]);
  assert.equal(result.valid, false);
  assert.match(result.errors[0], /không đúng định dạng|ngoài phạm vi/);
});

test('reports whether the selected route has assigned vehicles', () => {
  const raw = {
    tuyenList: { '04': { maTuyen: '04', tenTuyen: '04. Bến A - Bến B' } },
    xeList: [{ maTuyen: '04' }, { maTuyen: '04' }, { maTuyen: '05' }]
  };
  assert.deepEqual(getScheduleRouteReadiness(raw, '04. Bến A - Bến B'), { routeCode: '04', assignedVehicles: 2 });
  assert.equal(getScheduleRouteReadiness(raw, '05'), null);
});
