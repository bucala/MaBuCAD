import { create } from "zustand";

import type { MateEnd, MateKind } from "@/types/document";

import { useWorkspaceStore } from "./workspaceStore";

/** What the user is doing with mates in one Assembly tab. Not part of the document. */
interface MateSession {
  tabId: string;
  /** The mate being made, and its first side once that is picked. */
  picking: { kind: MateKind; first: MateEnd | null } | null;
  selectedId: string | null;
}

interface MateStore {
  session: MateSession | null;
  startPicking: (kind: MateKind) => void;
  pickFirst: (end: MateEnd) => void;
  stopPicking: () => void;
  selectMate: (id: string | null) => void;
}

const activeTab = () => useWorkspaceStore.getState().activeId;

export const useMateStore = create<MateStore>((set, get) => ({
  session: null,
  startPicking: (kind) => set({ session: { tabId: activeTab(), picking: { kind, first: null }, selectedId: null } }),
  pickFirst: (first) => {
    const { session } = get();
    if (session?.picking) set({ session: { ...session, picking: { ...session.picking, first } } });
  },
  stopPicking: () => {
    const { session } = get();
    if (session) set({ session: { ...session, picking: null } });
  },
  selectMate: (selectedId) => set({ session: { tabId: activeTab(), picking: null, selectedId } }),
}));

/** The active tab's mate session; switching tabs leaves it behind. */
export function useMateSession(): MateSession | null {
  const tabId = useWorkspaceStore((state) => state.activeId);
  return useMateStore((state) => (state.session?.tabId === tabId ? state.session : null));
}

/** Non-React access (commands, keyboard handlers). */
export function mateSessionNow(): MateSession | null {
  const { session } = useMateStore.getState();
  return session?.tabId === activeTab() ? session : null;
}
