import type { Container } from '@/stores/docker';
import type { UpdateUnit } from '@/utils/updateUnits';

/** The `<ref>` of a `container:<ref>` mode, or null for any other mode. */
export function parentRef(mode?: string): string | null {
  return mode?.startsWith('container:') ? mode.slice('container:'.length) : null;
}

/** The `container:<ref>` parents of a container: network, ipc and pid. */
export function parentRefs(c: Container): string[] {
  return [c.networkMode, c.ipcMode, c.pidMode].flatMap((mode) => parentRef(mode) ?? []);
}

/**
 * For each unit, the ids of the other units it must wait for: a unit holding a
 * container that joins another container's network, ipc or pid (`container:<id
 * or name>`) runs after the unit that owns that parent, so it does not start
 * with ids the parent's recreate is about to change. A parent that is in no
 * unit is followed through the full container list to its own parent, until a
 * container owned by a unit is reached. Units in a cycle have no safe order
 * among themselves, so only the waits inside the cycle are dropped.
 */
export function waitsFor(units: UpdateUnit[], all: Container[]): Map<string, Set<string>> {
  const owner = new Map<string, string>();
  const known = new Map<string, Container>();
  for (const c of all) {
    known.set(c.id, c);
    known.set(c.name, c);
  }
  for (const unit of units) {
    for (const c of unit.containers) {
      owner.set(c.id, unit.id);
      owner.set(c.name, unit.id);
      known.set(c.id, c);
      known.set(c.name, c);
    }
  }
  const waits = new Map<string, Set<string>>(units.map((u) => [u.id, new Set<string>()]));
  for (const unit of units) {
    const seen = new Set<string>();
    const follow = (c: Container) => {
      for (const ref of parentRefs(c)) {
        if (seen.has(ref)) continue;
        seen.add(ref);
        const parentUnit = owner.get(ref);
        if (parentUnit) {
          if (parentUnit !== unit.id) waits.get(unit.id)!.add(parentUnit);
          continue;
        }
        const parent = known.get(ref);
        if (parent) follow(parent);
      }
    };
    for (const c of unit.containers) follow(c);
  }

  // Tarjan's strongly connected components. Units in one component wait on
  // each other, so the waits between them go and every other wait stays.
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const component = new Map<string, number>();
  let counter = 0;
  let components = 0;
  const visit = (id: string) => {
    index.set(id, counter);
    low.set(id, counter);
    counter++;
    stack.push(id);
    onStack.add(id);
    for (const next of waits.get(id) ?? []) {
      if (!index.has(next)) {
        visit(next);
        low.set(id, Math.min(low.get(id)!, low.get(next)!));
      } else if (onStack.has(next)) {
        low.set(id, Math.min(low.get(id)!, index.get(next)!));
      }
    }
    if (low.get(id) === index.get(id)) {
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.set(member, components);
      } while (member !== id);
      components++;
    }
  };
  for (const u of units) if (!index.has(u.id)) visit(u.id);
  for (const [id, set] of waits) {
    // Deleting the current entry while iterating a Set is well defined.
    for (const next of set) if (component.get(next) === component.get(id)) set.delete(next);
  }
  return waits;
}
