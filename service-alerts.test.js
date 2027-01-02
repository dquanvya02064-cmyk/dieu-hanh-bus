const test = require('node:test');
const assert = require('node:assert/strict');
const { collectActiveNotices, validateNoticeRoute, validateNoticeWindow } = require('./service-alerts');

test('route notices are scoped to their route and global notices stay global', () => {
  const now = new Date('2027-01-02T05:00:00.000Z');
  const schedule = [
    { maTuyen: '04', noiDung: 'Tuyến 04 đổi lộ trình', tuNgay: '2027-01-02', tuGio: '00:00', denNgay: '2027-01-02', denGio: '23:59' },
    { noiDung: 'Toàn hệ thống', tuNgay: '2027-01-02', tuGio: '00:00', denNgay: '2027-01-02', denGio: '23:59' }
  ];

  assert.deepEqual(collectActiveNotices(schedule, now, '04'), {
    activeTexts: ['Toàn hệ thống'],
    routeAlerts: [{
      id: '',
      noiDung: 'Tuyến 04 đổi lộ trình',
      tuNgay: '2027-01-02',
      tuGio: '00:00',
      denNgay: '2027-01-02',
      denGio: '23:59'
    }]
  });
  assert.equal(collectActiveNotices(schedule, now, '05').routeAlerts.length, 0);
});

test('notice windows and route targets are validated', () => {
  assert.equal(validateNoticeWindow('2027-01-02', '08:00', '2027-01-02', '09:00'), '');
  assert.notEqual(validateNoticeWindow('2027-02-30', '08:00', '2027-03-01', '09:00'), '');
  assert.notEqual(validateNoticeWindow('2027-01-02', '09:00', '2027-01-02', '08:00'), '');
  assert.deepEqual(validateNoticeRoute({ tuyenList: { '04': { maTuyen: '04' } } }, '04'), { routeCode: '04', error: '' });
  assert.notEqual(validateNoticeRoute({ tuyenList: {} }, '04').error, '');
});
