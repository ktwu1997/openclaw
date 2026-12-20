import { projectSessionActorContextMetadata } from "./session-actor-context-metadata.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";
import {
  estimateSessionActorStoredStateBytes,
  resolveSessionActorResidencyBudgetBytes,
} from "./session-actor-residency-bytes.js";
import { retainSessionActorTranscriptWindow } from "./session-actor-transcript-window.worker.js";

const MAX_RESIDENT_SESSIONS = 128;

export type SessionActorResidencyOptions = {
  maxResidentSessions?: number;
  maxResidentBytes?: number;
};

export function createSessionActorResidency(options: SessionActorResidencyOptions = {}) {
  const maxResidentSessions = options.maxResidentSessions ?? MAX_RESIDENT_SESSIONS;
  const maxResidentBytes = options.maxResidentBytes ?? resolveSessionActorResidencyBudgetBytes();
  const residents = new Map<
    string,
    { state: SessionActorStoredState; bytes: number | undefined }
  >();
  let residentBytes = 0;
  let oversizedKey: string | undefined;
  const drop = (key: string) => {
    residentBytes -= residents.get(key)?.bytes ?? 0;
    residents.delete(key);
    if (oversizedKey === key) {
      oversizedKey = undefined;
    }
  };
  const measure = (key: string, state: SessionActorStoredState) => {
    const bytes = estimateSessionActorStoredStateBytes(state);
    if (bytes <= maxResidentBytes) {
      return bytes;
    }
    if (oversizedKey !== undefined) {
      drop(oversizedKey);
    }
    oversizedKey = key;
    return 0;
  };
  return {
    get: (key: string) => residents.get(key)?.state,
    touch(key: string) {
      const held = residents.get(key)!;
      residents.delete(key);
      residents.set(key, held);
    },
    drop,
    remember(state: SessionActorStoredState) {
      const key = state.hot.target.sessionKey;
      const oversized = oversizedKey === key;
      drop(key);
      retainSessionActorTranscriptWindow(state);
      state.transcript.contextMetadata = projectSessionActorContextMetadata(state);
      state.transcript.payloads = new Map();
      if (residents.size === 1) {
        for (const [residentKey, resident] of residents) {
          if (resident.bytes === undefined) {
            resident.bytes = measure(residentKey, resident.state);
            residentBytes += resident.bytes;
          }
        }
      }
      const bytes = oversized ? 0 : residents.size === 0 ? undefined : measure(key, state);
      if (oversized) {
        oversizedKey = key;
      }
      residents.set(key, { state, bytes });
      residentBytes += bytes ?? 0;
      for (const oldest of residents.keys()) {
        if (
          residents.size <= maxResidentSessions &&
          (residents.size <= 1 || residentBytes <= maxResidentBytes)
        ) {
          break;
        }
        if (oldest !== oversizedKey || residents.size > maxResidentSessions) {
          drop(oldest);
        }
      }
    },
    clear() {
      residents.clear();
      residentBytes = 0;
      oversizedKey = undefined;
    },
  };
}
