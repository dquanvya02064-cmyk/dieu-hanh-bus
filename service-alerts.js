function isValidISODate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isValidClockTime(value) {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(value || ''));
}

function validateNoticeWindow(tuNgay, tuGio, denNgay, denGio) {
  if (!isValidISODate(tuNgay) || !isValidISODate(denNgay) || !isValidClockTime(tuGio) || !isValidClockTime(denGio)) {
    return 'Ngày hoặc giờ thông báo không hợp lệ.';
  }
  const start = new Date(`${tuNgay}T${tuGio}:00+07:00`);
  const end = new Date(`${denNgay}T${denGio}:00+07:00`);
  return end > start ? '' : 'Thời gian kết thúc phải lớn hơn thời gian bắt đầu.';
}

function validateNoticeRoute(raw, value) {
  const routeCode = String(value || '').trim().toUpperCase();
  if (!routeCode) return { routeCode: '', error: '' };
  const exists = Object.entries(raw.tuyenList || {}).some(([key, route]) =>
    String((route && route.maTuyen) || key).trim().toUpperCase() === routeCode
  );
  return exists
    ? { routeCode, error: '' }
    : { routeCode: '', error: 'Tuyến áp dụng không tồn tại hoặc đã bị xóa.' };
}

function collectActiveNotices(scheduleList, now, requestedRoute) {
  const activeTexts = [];
  const routeAlerts = [];
  const routeCode = String(requestedRoute || '').trim().toUpperCase();

  for (const item of Array.isArray(scheduleList) ? scheduleList : []) {
    const start = new Date(`${item.tuNgay}T${String(item.tuGio || '00:00').slice(0, 5)}:00+07:00`);
    const endTime = item.denGio
      ? `${String(item.denGio).slice(0, 5)}:00`
      : '23:59:59';
    const end = new Date(`${item.denNgay}T${endTime}+07:00`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || now < start || now > end) continue;

    const noticeRoute = String(item.maTuyen || '').trim().toUpperCase();
    const content = String(item.noiDung || '').trim();
    if (noticeRoute && noticeRoute === routeCode && content) {
      routeAlerts.push({
        id: String(item.id || ''),
        noiDung: content,
        tuNgay: item.tuNgay,
        tuGio: item.tuGio || '00:00',
        denNgay: item.denNgay,
        denGio: item.denGio || '23:59'
      });
    } else if (!noticeRoute && content && !activeTexts.includes(content)) {
      activeTexts.push(content);
    }
  }
  return { activeTexts, routeAlerts };
}

module.exports = { collectActiveNotices, validateNoticeRoute, validateNoticeWindow };
