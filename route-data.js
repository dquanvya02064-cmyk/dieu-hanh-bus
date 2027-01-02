function deleteRouteData(raw, routeCode) {
  const maTuyen = String(routeCode || '').trim().toUpperCase();
  if (!maTuyen || maTuyen === 'DP') return null;

  const routeEntry = Object.entries(raw.tuyenList || {}).find(([key, route]) =>
    String(route?.maTuyen || key).trim().toUpperCase() === maTuyen
  );
  if (!routeEntry) return null;

  const [routeKey] = routeEntry;
  delete raw.tuyenList[routeKey];

  const xeList = Array.isArray(raw.xeList) ? raw.xeList : [];
  const affectedVehicles = xeList.filter(x =>
    String(x.maTuyen || '').trim().toUpperCase() === maTuyen
  );
  raw.xeList = xeList.map(x =>
    String(x.maTuyen || '').trim().toUpperCase() === maTuyen
      ? { ...x, maTuyen: 'DP', updatedAt: new Date() }
      : x
  );

  let cancelledSchedules = 0;
  for (const list of [raw.scheduledRouteUpdates, raw.scheduledFleetUpdates]) {
    if (!Array.isArray(list)) continue;
    list.forEach(item => {
      if (item && item.status === 'pending' && String(item.maTuyen || '').trim().toUpperCase() === maTuyen) {
        item.status = 'cancelled';
        cancelledSchedules++;
      }
    });
  }

  return { vehicleCount: affectedVehicles.length, cancelledSchedules };
}

module.exports = { deleteRouteData };
