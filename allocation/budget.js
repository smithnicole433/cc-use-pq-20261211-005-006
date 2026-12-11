import { terms, departmentNames } from '../curriculum/catalog.js';
import { poolKey, summarizeExpansions } from './expansion.js';

const teachers = [
  ['math', 44, 20],
  ['systems', 50, 22],
  ['design', 43, 13]
];

const laboratories = [
  ['basic', 31, 14, '基础实验室'],
  ['advanced', 30, 10, '综合实验室'],
  ['compute', 35, 12, '计算实验室']
];

export function capacityCalendar() {
  return terms.flatMap(term => [
    ...teachers.map(([id, limit, protectedHours]) => ({
      type: 'teacher', id, title: departmentNames[id], limit, protectedHours, term
    })),
    ...laboratories.map(([id, limit, protectedHours, title]) => ({
      type: 'lab', id, title, limit, protectedHours, term
    }))
  ]);
}

function groupedOfferings(programs, catalog) {
  const groups = new Map();
  for (const program of programs) {
    for (const { course: id, term } of program.offerings) {
      const course = catalog.byId(id);
      const key = [term, id, course.shareable ? 'shared' : program.id].join('/');
      if (!groups.has(key)) {
        groups.set(key, { course, term, entries: [] });
      }
      groups.get(key).entries.push({ program: program.id, entrants: program.entrants });
    }
  }
  return [...groups.values()].map(({ course, term, entries }) => {
    entries.sort((left, right) => left.program.localeCompare(right.program, 'en'));
    const entrants = entries.reduce((total, member) => total + member.entrants, 0);
    const sections = Math.ceil(entrants / course.seats);
    return {
      course: course.id,
      title: course.title,
      term,
      department: course.department,
      lab: course.lab,
      entrants,
      sections,
      seats: sections * course.seats,
      teachingHours: sections * course.teachingHours,
      labHours: sections * course.labHours,
      entries
    };
  }).sort((left, right) => left.term - right.term || left.course.localeCompare(right.course, 'en')
     || left.entries[0].program.localeCompare(right.entries[0].program, 'en'));
}

function budgetKey(type, id, term) {
  return [type, id, term].join('/');
}

function recordUsage(rows, group, type, id, hours) {
  const budget = rows.get(budgetKey(type, id, group.term));
  budget.hours += hours;
  budget.uses.push({
    course: group.course, sections: group.sections, hours,
    members: group.entries.map(entry => entry.program)
  });
}

export function resourceAudit(programs, catalog, options = {}) {
  const expansions = options.expansions ?? [];
  const contingentIds = options.contingentIds ? new Set(options.contingentIds) : null;
  const hasExpansionLedger = expansions.length > 0;
  const totals = summarizeExpansions(expansions);
  const rooms = new Map(capacityCalendar().map(entry => {
    const key = budgetKey(entry.type, entry.id, entry.term);
    const confirmedAdd = totals.confirmed.get(key) ?? 0;
    const contingentAdd = totals.contingent.get(key) ?? 0;
    const room = { ...entry, hours: 0, uses: [] };
    if (hasExpansionLedger) {
      room.expansionHours = confirmedAdd;
      room.contingentHours = contingentAdd;
      room.available = entry.limit - entry.protectedHours + confirmedAdd;
      room.contingentAvailable = room.available + contingentAdd;
    }
    return [key, room];
  }));
  const offerings = groupedOfferings(programs, catalog);
  for (const group of offerings) {
    recordUsage(rooms, group, 'teacher', group.department, group.teachingHours);
    if (group.lab) recordUsage(rooms, group, 'lab', group.lab, group.labHours);
  }
  const budgets = [...rooms.values()].map(row => {
    if (!hasExpansionLedger) {
      return {
        ...row,
        available: row.limit - row.protectedHours,
        remaining: row.limit - row.protectedHours - row.hours
      };
    }
    const contingentForSelection = contingentIds
      ? expansions.filter(e => contingentIds.has(e.id)
        && poolKey(e.poolType, e.poolId, e.term) === budgetKey(row.type, row.id, row.term)
        && e.status === 'pending')
        .reduce((sum, e) => sum + e.plannedHours, 0)
      : row.contingentHours;
    return {
      ...row,
      remaining: row.available - row.hours,
      contingentAvailable: row.available + contingentForSelection,
      contingentRemaining: row.available + contingentForSelection - row.hours,
      contingentHours: contingentForSelection
    };
  });
  const overbooked = budgets.filter(row => row.remaining < 0).map(row => ({
    code: 'CAPACITY', type: row.type, pool: row.id, term: row.term,
    demand: row.hours, available: row.available, excess: -row.remaining
  }));
  const contingentOverbooked = hasExpansionLedger
    ? budgets.filter(row => row.contingentRemaining < 0).map(row => ({
      code: 'CAPACITY_CONTINGENT', type: row.type, pool: row.id, term: row.term,
      demand: row.hours, available: row.contingentAvailable,
      excess: -row.contingentRemaining
    }))
    : [];
  return {
    offerings, budgets, overbooked, contingentOverbooked,
    passed: overbooked.length === 0,
    contingentPassed: contingentOverbooked.length === 0
  };
}

function demandKey(row) {
  return [row.type, row.id, row.term].join('/');
}

export function capacityChanges(before, after) {
  const previous = new Map(before.budgets.map(row => [demandKey(row), row]));
  return after.budgets.flatMap(row => {
    const prior = previous.get(demandKey(row));
    if (row.hours === prior.hours) return [];
    return [{
      pool: row.title, type: row.type, term: row.term, id: row.id,
      before: prior.hours, after: row.hours, available: row.available,
      remainingBefore: prior.remaining, remainingAfter: row.remaining
    }];
  });
}
