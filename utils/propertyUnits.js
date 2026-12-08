const OCCUPANCY_STATUSES = new Set(["unknown", "vacant", "occupied"]);
const AVAILABILITY_STATUSES = new Set(["available", "unavailable"]);
const MAX_UNITS_PER_REQUEST = 500;

const isArchivedUnit = (unit) =>
  unit?.isArchived === true || Boolean(unit?.archivedAt);

const getUnitOccupancyStatus = (unit) =>
  OCCUPANCY_STATUSES.has(unit?.occupancyStatus)
    ? unit.occupancyStatus
    : "unknown";

const getUnitAvailabilityStatus = (unit) =>
  AVAILABILITY_STATUSES.has(unit?.availabilityStatus)
    ? unit.availabilityStatus
    : unit?.isAvailable === false
      ? "unavailable"
      : "available";

const normalizeUnit = (unit) => {
  const availabilityStatus = getUnitAvailabilityStatus(unit);
  const occupancyStatus = getUnitOccupancyStatus(unit);
  const archived = isArchivedUnit(unit);

  return {
    ...unit,
    floor: typeof unit?.floor === "string" ? unit.floor.trim() : "",
    unitNumber:
      typeof unit?.unitNumber === "string" ? unit.unitNumber.trim() : "",
    unitType: typeof unit?.unitType === "string" ? unit.unitType.trim() : "",
    occupancyStatus,
    availabilityStatus,
    isAvailable: availabilityStatus === "available",
    isArchived: archived,
    archivedAt: archived ? unit.archivedAt ?? new Date() : null,
  };
};

const isUnitAvailableForPurpose = (unit, purpose) =>
  !isArchivedUnit(unit) &&
  getUnitAvailabilityStatus(unit) === "available" &&
  (purpose !== "rent" || getUnitOccupancyStatus(unit) !== "occupied");

const getUnitCounts = (units = [], purpose = "rent") => {
  const activeUnits = units.filter((unit) => !isArchivedUnit(unit));
  return {
    total: activeUnits.length,
    available: activeUnits.filter((unit) =>
      isUnitAvailableForPurpose(unit, purpose),
    ).length,
  };
};

const validateUnitList = (units, maxCount = MAX_UNITS_PER_REQUEST) => {
  if (!Array.isArray(units)) return "Units must be a list.";
  if (units.length > maxCount) {
    return `A maximum of ${maxCount} units can be submitted at once.`;
  }

  const unitNumbers = new Set();
  for (const unit of units) {
    if (
      !unit ||
      typeof unit.unitNumber !== "string" ||
      !unit.unitNumber.trim() ||
      typeof unit.unitType !== "string" ||
      !unit.unitType.trim()
    ) {
      return "Every unit must have a unit number and type.";
    }

    const normalizedNumber = unit.unitNumber.trim().toLocaleLowerCase();
    if (unitNumbers.has(normalizedNumber)) {
      return `Unit number "${unit.unitNumber.trim()}" is duplicated.`;
    }
    unitNumbers.add(normalizedNumber);

    if (
      unit.occupancyStatus !== undefined &&
      !OCCUPANCY_STATUSES.has(unit.occupancyStatus)
    ) {
      return `Unit "${unit.unitNumber.trim()}" has an invalid occupancy status.`;
    }
    if (
      unit.availabilityStatus !== undefined &&
      !AVAILABILITY_STATUSES.has(unit.availabilityStatus)
    ) {
      return `Unit "${unit.unitNumber.trim()}" has an invalid availability status.`;
    }
  }

  return undefined;
};

module.exports = {
  AVAILABILITY_STATUSES,
  MAX_UNITS_PER_REQUEST,
  OCCUPANCY_STATUSES,
  getUnitAvailabilityStatus,
  getUnitCounts,
  getUnitOccupancyStatus,
  isArchivedUnit,
  isUnitAvailableForPurpose,
  normalizeUnit,
  validateUnitList,
};
