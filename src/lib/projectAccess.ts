// Which local projects are open in memory.
//
// `localPlane` installs the real list. Tests install their own, so the library
// modules can copy media between a project and the studio without pulling in
// the plane (and the hook it imports).
import type { LocalStore } from "./localStore.ts";

let list = (): LocalStore[] => [];
let one = (_id: string): LocalStore | null => null;

export function bindProjectAccess(
  l: () => LocalStore[],
  o: (id: string) => LocalStore | null,
): void {
  list = l;
  one = o;
}

export function projectStores(): LocalStore[] {
  return list();
}

export function projectStore(id: string): LocalStore | null {
  return one(id);
}
