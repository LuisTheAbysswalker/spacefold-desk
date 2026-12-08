import { z } from 'zod';
import { SlackDoctorResultSchema, type SlackDoctorResult } from '../../shared/types';

const STORAGE_KEY = 'spacefold-desk:slack-doctor-last';

const CachedSlackDoctorSchema = z.object({
  report: SlackDoctorResultSchema,
  checkedAt: z.number().finite().positive(),
});

export interface CachedSlackDoctor {
  readonly report: SlackDoctorResult;
  readonly checkedAt: number;
}

export function loadCachedSlackDoctor(): CachedSlackDoctor | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    const validated = CachedSlackDoctorSchema.safeParse(parsed);
    if (!validated.success) {
      return null;
    }
    return {
      report: validated.data.report,
      checkedAt: validated.data.checkedAt,
    };
  } catch {
    return null;
  }
}

export function saveCachedSlackDoctor(
  report: SlackDoctorResult,
  checkedAt: number = Date.now(),
): CachedSlackDoctor {
  const payload: CachedSlackDoctor = { report, checkedAt };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage unavailability in restricted contexts
  }
  return payload;
}

export function clearCachedSlackDoctor(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}
