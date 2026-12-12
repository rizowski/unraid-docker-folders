import { describe, it, expect } from 'vitest';
import type { Container } from '@/stores/docker';
import { makeContainer } from '@/test/fixtures';
import type { UpdateUnit } from '../updateUnits';
import { parentRefs, waitsFor } from '../updateWaits';

function c(name: string, modes: Partial<Pick<Container, 'networkMode' | 'ipcMode' | 'pidMode'>> = {}): Container {
  return makeContainer({ id: `id-${name}`, name, ...modes });
}

function unit(id: string, ...containers: Container[]): UpdateUnit {
  return { kind: 'image', id, image: `img-${id}`, containers };
}

/** unit id => sorted ids it waits for, dropping units that wait for nothing. */
function waits(units: UpdateUnit[], all: Container[] = []): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [id, set] of waitsFor(units, all)) if (set.size) out[id] = [...set].sort();
  return out;
}

describe('parentRefs', () => {
  it('collects the container: parents of network, ipc and pid', () => {
    expect(parentRefs(c('a', { networkMode: 'container:vpn', ipcMode: 'container:ipc', pidMode: 'container:pid' }))).toEqual([
      'vpn',
      'ipc',
      'pid',
    ]);
  });

  it('ignores other modes and missing ones', () => {
    expect(parentRefs(c('a', { networkMode: 'bridge', ipcMode: 'host' }))).toEqual([]);
    expect(parentRefs(c('a'))).toEqual([]);
  });
});

describe('waitsFor', () => {
  it('has an empty wait set for every unit when nothing joins anything', () => {
    const map = waitsFor([unit('u1', c('a')), unit('u2', c('b'))], []);
    expect([...map.keys()]).toEqual(['u1', 'u2']);
    expect([...map.values()].every((s) => s.size === 0)).toBe(true);
  });

  it('makes a child unit wait for the unit owning its parent, by name or by id', () => {
    const vpn = c('vpn');
    expect(waits([unit('p', vpn), unit('byName', c('x', { networkMode: 'container:vpn' }))])).toEqual({ byName: ['p'] });
    expect(waits([unit('p', vpn), unit('byId', c('y', { pidMode: `container:${vpn.id}` }))])).toEqual({ byId: ['p'] });
  });

  it('does not make a unit wait for itself', () => {
    expect(waits([unit('u', c('vpn'), c('x', { networkMode: 'container:vpn' }))])).toEqual({});
  });

  it('follows a parent that is in no unit to its own parent', () => {
    const middle = c('middle', { networkMode: 'container:vpn' });
    const child = c('child', { networkMode: 'container:middle' });
    expect(waits([unit('p', c('vpn')), unit('k', child)], [middle])).toEqual({ k: ['p'] });
  });

  it('drops the waits inside a cycle and keeps the others', () => {
    const a = c('a', { networkMode: 'container:b' });
    const b = c('b', { ipcMode: 'container:a' });
    const tail = c('tail', { networkMode: 'container:a' });
    expect(waits([unit('ua', a), unit('ub', b), unit('ut', tail)])).toEqual({ ut: ['ua'] });
  });

  it('stops on a loop among containers outside every unit', () => {
    const x = c('x', { networkMode: 'container:y' });
    const y = c('y', { networkMode: 'container:x' });
    expect(waits([unit('u', c('k', { networkMode: 'container:x' }))], [x, y])).toEqual({});
  });
});
