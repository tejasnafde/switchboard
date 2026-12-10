/**
 * Per-device project and machine visibility for the consolidated project list.
 *
 * Hiding a machine or project only affects this phone's view; nothing is
 * deleted and no remote machine or access permission is changed.
 */
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { isDemoConnection } from '@shared/phone-demo/phone-demo'

interface ProjectVisibilityState {
  hiddenMachineIds: string[]
  hiddenAnchorKeys: string[]
  hideMachine: (machineId: string) => void
  showMachine: (machineId: string) => void
  hideProject: (anchorKey: string) => void
  showProject: (anchorKey: string) => void
  showAll: () => void
  forgetMachine: (machineId: string) => void
}

export const useProjectVisibilityStore = create<ProjectVisibilityState>()(
  persist(
    (set) => ({
      hiddenMachineIds: [],
      hiddenAnchorKeys: [],
      hideMachine: (machineId) =>
        set((s) =>
          s.hiddenMachineIds.includes(machineId) ? {} : { hiddenMachineIds: [...s.hiddenMachineIds, machineId] },
        ),
      showMachine: (machineId) =>
        set((s) =>
          s.hiddenMachineIds.includes(machineId)
            ? { hiddenMachineIds: s.hiddenMachineIds.filter((id) => id !== machineId) }
            : {},
        ),
      hideProject: (anchorKey) =>
        set((s) =>
          s.hiddenAnchorKeys.includes(anchorKey) ? {} : { hiddenAnchorKeys: [...s.hiddenAnchorKeys, anchorKey] },
        ),
      showProject: (anchorKey) =>
        set((s) =>
          s.hiddenAnchorKeys.includes(anchorKey)
            ? { hiddenAnchorKeys: s.hiddenAnchorKeys.filter((k) => k !== anchorKey) }
            : {},
        ),
      showAll: () => set({ hiddenMachineIds: [], hiddenAnchorKeys: [] }),
      forgetMachine: (machineId) =>
        set((s) =>
          s.hiddenMachineIds.includes(machineId)
            ? { hiddenMachineIds: s.hiddenMachineIds.filter((id) => id !== machineId) }
            : {},
        ),
    }),
    {
      name: 'sb-project-visibility',
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (s) => ({
        hiddenMachineIds: s.hiddenMachineIds.filter((id) => !isDemoConnection(id)),
        hiddenAnchorKeys: s.hiddenAnchorKeys,
      }),
    },
  ),
)
