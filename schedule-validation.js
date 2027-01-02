function foldCell(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toUpperCase()
    .replace(/Đ/g, 'D')
    .trim();
}

function validateScheduleRawData(rawData) {
  const errors = new Set();
  if (!Array.isArray(rawData) || rawData.length === 0) {
    return { valid: false, errors: ['Bảng giờ chạy đang trống.'] };
  }
  if (rawData.length > 2000 || rawData.some(row =>
    !Array.isArray(row) || row.length > 200 || row.some(cell => String(cell == null ? '' : cell).length > 1000)
  )) {
    return { valid: false, errors: ['Bảng giờ chạy có cấu trúc hoặc kích thước không hợp lệ.'] };
  }

  const headerIndex = rawData.findIndex(row => {
    const first = foldCell(row[0]);
    const second = foldCell(row[1]);
    return ['NOT', 'XE', 'STT', 'TT'].includes(first) && second.includes('DAU');
  });
  if (headerIndex < 0) {
    return { valid: false, errors: ['Không nhận diện được hàng tiêu đề (Nốt/Xe và Đầu A-B).'] };
  }

  let validTimeCount = 0;
  for (const row of rawData.slice(headerIndex + 1)) {
    for (const cell of row.slice(2)) {
      const value = String(cell == null ? '' : cell).trim();
      if (!/\d{1,2}:\d{1,2}/.test(value)) continue;
      const match = value.match(/^(\d{1,2}):(\d{2})$/);
      if (!match) {
        errors.add('Có giờ chạy không đúng định dạng.');
        continue;
      }
      const hour = Number(match[1]);
      const minute = Number(match[2]);
      if (hour > 23 || minute > 59) {
        errors.add('Có giờ chạy nằm ngoài phạm vi hợp lệ.');
        continue;
      }
      validTimeCount++;
    }
  }

  if (validTimeCount === 0 && errors.size === 0) {
    errors.add('Không tìm thấy giờ chạy hợp lệ sau hàng tiêu đề.');
  }
  const errorList = Array.from(errors).slice(0, 5);
  return { valid: errorList.length === 0, errors: errorList };
}

function getScheduleRouteReadiness(raw, routeName) {
  const requestedRoute = String(routeName || '').trim().toUpperCase();
  const routeEntry = Object.entries(raw.tuyenList || {}).find(([key, route]) =>
    String((route && route.tenTuyen) || '').trim().toUpperCase() === requestedRoute ||
    String((route && route.maTuyen) || key).trim().toUpperCase() === requestedRoute
  );
  if (!routeEntry || !routeEntry[1]) return null;
  const [routeKey, route] = routeEntry;
  const routeCode = String(route.maTuyen || routeKey).trim().toUpperCase();
  const assignedVehicles = Array.isArray(raw.xeList)
    ? raw.xeList.filter(vehicle => String((vehicle && vehicle.maTuyen) || '').trim().toUpperCase() === routeCode).length
    : 0;
  return { routeCode, assignedVehicles };
}

module.exports = { getScheduleRouteReadiness, validateScheduleRawData };
