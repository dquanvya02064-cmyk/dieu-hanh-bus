const test = require('node:test');
const assert = require('node:assert/strict');
const { deleteRouteData } = require('./route-data');

test('deleting a route transfers its vehicles and cancels pending route schedules only', () => {
  const raw = {
    tuyenList: {
      'route-1': { maTuyen: 'R-1', tenTuyen: 'Tuyến cần xóa' },
      'route-2': { maTuyen: 'R-2', tenTuyen: 'Tuyến giữ lại' }
    },
    xeList: [
      { bks: '29A-111', maTuyen: ' r-1 ' },
      { bks: '29A-222', maTuyen: 'R-2' }
    ],
    scheduledRouteUpdates: [
      { maTuyen: 'r-1', status: 'pending' },
      { maTuyen: 'R-1', status: 'applied' }
    ],
    scheduledFleetUpdates: [{ maTuyen: 'R-1', status: 'pending' }],
    bieuDoList: [{ tuyen: 'R-1' }],
    xepNotList: { 'R-1': { retained: true } }
  };

  const result = deleteRouteData(raw, ' r-1 ');

  assert.deepEqual(result, { vehicleCount: 1, cancelledSchedules: 2 });
  assert.deepEqual(Object.keys(raw.tuyenList), ['route-2']);
  assert.equal(raw.xeList[0].maTuyen, 'DP');
  assert.equal(raw.xeList[1].maTuyen, 'R-2');
  assert.equal(raw.scheduledRouteUpdates[0].status, 'cancelled');
  assert.equal(raw.scheduledRouteUpdates[1].status, 'applied');
  assert.equal(raw.scheduledFleetUpdates[0].status, 'cancelled');
  assert.equal(raw.bieuDoList[0].tuyen, 'R-1');
  assert.equal(raw.xepNotList['R-1'].retained, true);
});

test('missing routes and the DP sentinel are not deleted', () => {
  const raw = { tuyenList: { DP: { maTuyen: 'DP' } }, xeList: [] };
  const original = structuredClone(raw);

  assert.equal(deleteRouteData(raw, 'MISSING'), null);
  assert.equal(deleteRouteData(raw, 'DP'), null);
  assert.deepEqual(raw, original);
});
