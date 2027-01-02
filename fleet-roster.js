function normalizeFleetRosterKey(routeCode, plate) {
  const route = String(routeCode || '').trim().toUpperCase();
  const vehicle = String(plate || '').replace(/[\s.-]/g, '').toUpperCase();
  return `${route}|${vehicle}`;
}

function attachRosterSlotsToVehicles(vehicles, routeRosters) {
  const slotsByVehicle = new Map();
  for (const { maTuyen, roster } of Array.isArray(routeRosters) ? routeRosters : []) {
    for (const entry of Array.isArray(roster) ? roster : []) {
      const key = normalizeFleetRosterKey(maTuyen, entry.vehicle);
      if (key && entry.slot) slotsByVehicle.set(key, String(entry.slot));
    }
  }

  return (Array.isArray(vehicles) ? vehicles : []).map(vehicle => ({
    ...vehicle,
    not: slotsByVehicle.get(normalizeFleetRosterKey(vehicle.maTuyen, vehicle.bks)) || vehicle.not || vehicle.slot || ''
  }));
}

module.exports = { attachRosterSlotsToVehicles };
