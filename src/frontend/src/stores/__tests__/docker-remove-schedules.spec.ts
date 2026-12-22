import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useDockerStore } from '../docker';
import { useScheduleStore } from '../schedules';
import { makeContainer } from '@/test/fixtures';

vi.mock('@/utils/csrf', () => ({
  apiFetch: vi.fn(),
  getCsrfToken: vi.fn(() => ''),
}));

import { apiFetch } from '@/utils/csrf';

const mockApiFetch = vi.mocked(apiFetch);
const reply = (body: Record<string, unknown>) => ({ ok: true, status: 200, json: async () => body }) as Response;

/** The body field `apiFetch` was given for the first call. */
const firstBody = () => mockApiFetch.mock.calls[0]![1]?.body;

describe('docker store - removing a container and its schedules (#62)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockApiFetch.mockReset();
    mockApiFetch.mockResolvedValue(reply({ success: true, containers: [], schedules: [], folders: [] }));
  });

  it('sends no schedule flag by default', async () => {
    const store = useDockerStore();
    store.containers = [makeContainer({ id: 'a' })];
    await store.removeContainer('a');
    expect(JSON.stringify(firstBody() ?? {})).not.toContain('delete_schedules');
  });

  it('sends delete_schedules when asked, next to remove_image', async () => {
    const store = useDockerStore();
    store.containers = [makeContainer({ id: 'a' })];
    await store.removeContainer('a', true, true);
    const sent = JSON.stringify(firstBody());
    expect(sent).toContain('delete_schedules');
    expect(sent).toContain('remove_image');
  });

  it('refetches schedules after a removal, since they were disabled or deleted', async () => {
    const store = useDockerStore();
    const schedules = useScheduleStore();
    schedules.fetchSchedules = vi.fn().mockResolvedValue(undefined);
    store.containers = [makeContainer({ id: 'a' })];
    await store.removeContainer('a');
    expect(schedules.fetchSchedules).toHaveBeenCalled();
  });
});
