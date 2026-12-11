import { capacityChanges } from '../allocation/budget.js';

function placementMap(snapshot) {
  return new Map(snapshot.plan.offerings.map(item => [item.course, item.term]));
}

function settlementBrief(snapshot) {
  if (!snapshot) return null;
  if (snapshot.settlement) {
    const item = snapshot.settlement;
    return {
      kind: item.kind,
      targetEntrants: item.targetEntrants,
      approvedEntrants: item.approvedEntrants,
      floorEntrants: item.floorEntrants,
      note: item.note,
      stamp: item.stamp,
      expansionBasis: item.expansionBasis.map(row => ({
        id: row.id, poolTitle: row.poolTitle, term: row.term,
        plannedHours: row.plannedHours, status: row.status,
        statusLabel: row.statusLabel, arrivedHours: row.arrivedHours,
        confirmedHours: row.confirmedHours
      }))
    };
  }
  const basis = snapshot.supplyBasis;
  if (basis && basis.expansions.length) {
    return {
      kind: 'standard',
      targetEntrants: snapshot.plan.entrants,
      approvedEntrants: snapshot.plan.entrants,
      floorEntrants: null,
      note: snapshot.note,
      stamp: snapshot.stamp,
      expansionBasis: basis.expansions.map(row => ({
        id: row.id, poolTitle: row.poolTitle, term: row.term,
        plannedHours: row.plannedHours, status: row.status,
        statusLabel: row.statusLabel, arrivedHours: row.arrivedHours,
        confirmedHours: row.confirmedHours
      }))
    };
  }
  return null;
}

export function compareEditions(before, after) {
  const earlier = placementMap(before);
  const later = placementMap(after);
  const courses = [...new Set([...earlier.keys(), ...later.keys()])].sort();
  return {
    from: before.plan.edition, to: after.plan.edition,
    entrants: { before: before.plan.entrants, after: after.plan.entrants },
    foundation: { before: before.audit.degree.foundationCredits, after: after.audit.degree.foundationCredits },
    practice: { before: before.audit.degree.practiceCredits, after: after.audit.degree.practiceCredits },
    offerings: courses.flatMap(course => {
      const previous = earlier.get(course) ?? null;
      const next = later.get(course) ?? null;
      return previous === next ? [] : [{ course, before: previous, after: next }];
    }),
    resources: capacityChanges(before.audit.capacity, after.audit.capacity),
    portfolios: [before.audit.comparableEditions, after.audit.comparableEditions],
    settlements: [settlementBrief(before), settlementBrief(after)]
  };
}
