const test = require('node:test');
const assert = require('node:assert/strict');
const { attachRosterSlotsToVehicles } = require('./fleet-roster');

test('fleet roster slots match exact plates and stay scoped to their route', () => {
  const vehicles = [
    { bks: '29E-958.52', maTuyen: '43' },
    { bks: '29E-959.52', maTuyen: '43' },
    { bks: '29E-958.52', maTuyen: '44' }
  ];
  const routeRosters = [{
    maTuyen: '43',
    roster: [
      { vehicle: '29E 958.52', slot: 'Nốt 5' },
      { vehicle: '29E-959.52', slot: 'Nghỉ / Ra bảng' }
    ]
  }];

  assert.deepEqual(attachRosterSlotsToVehicles(vehicles, routeRosters), [
    { bks: '29E-958.52', maTuyen: '43', not: 'Nốt 5' },
    { bks: '29E-959.52', maTuyen: '43', not: 'Nghỉ / Ra bảng' },
    { bks: '29E-958.52', maTuyen: '44', not: '' }
  ]);
});

test('unmatched vehicles retain any existing slot value', () => {
  assert.deepEqual(
    attachRosterSlotsToVehicles([{ bks: '29A-123', maTuyen: '43', slot: 'Nốt 2' }], []),
    [{ bks: '29A-123', maTuyen: '43', slot: 'Nốt 2', not: 'Nốt 2' }]
  );
});
