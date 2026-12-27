import { create } from "zustand";
import { persist } from "zustand/middleware";

export type AppTheme = "midnight" | "arctic-dawn" | "glacier-glass" | "glass-walkers" | "pixel-night";

export const isDarkTheme = (theme: unknown) => theme === "midnight" || theme === "pixel-night";
const PREVIOUS_DEFAULT_BACKGROUND_URL = "/images/arctic-dawn-journey.jpg";

interface UiState {
  theme: AppTheme;
  bgPreset: string;
  customBgUrl: string | null;
  backgroundBlur: number;
  backgroundDim: number;
  sidebarCollapsed: boolean;
  desktopPetVisible: boolean;

  setTheme: (theme: AppTheme) => void;
  toggleTheme: () => void;
  setBgPreset: (preset: string) => void;
  setCustomBgUrl: (url: string | null) => void;
  setBackgroundBlur: (blur: number) => void;
  setBackgroundDim: (dim: number) => void;
  toggleSidebar: () => void;
  setDesktopPetVisible: (visible: boolean) => void;
}

export const useUiStore = create<UiState>()(
  persist(
    (set) => ({
      theme: "arctic-dawn",
      bgPreset: "mesh-amber",
      customBgUrl: null,
      backgroundBlur: 0,
      backgroundDim: 30,
      sidebarCollapsed: true,
      desktopPetVisible: true,

      setTheme: (theme) => set({ theme }),
      toggleTheme: () => set((state) => ({
        theme: state.theme === "midnight" ? "arctic-dawn" : "midnight",
      })),
      setBgPreset: (preset) => set({ bgPreset: preset }),
      setCustomBgUrl: (url) => set({ customBgUrl: url }),
      setBackgroundBlur: (blur) => set({ backgroundBlur: Math.min(18, Math.max(0, blur)) }),
      setBackgroundDim: (dim) => set({ backgroundDim: Math.min(70, Math.max(0, dim)) }),
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      setDesktopPetVisible: (visible) => set({ desktopPetVisible: visible }),
    }),
    {
      name: "nova-ui",
      version: 4,
      migrate: (persistedState, version) => {
        const state = persistedState as Partial<UiState>;
        return {
          ...state,
          customBgUrl: version < 4 && state.customBgUrl === PREVIOUS_DEFAULT_BACKGROUND_URL
            ? null : state.customBgUrl ?? null,
          backgroundBlur: state.backgroundBlur ?? 0,
          backgroundDim: state.backgroundDim ?? 30,
        } as UiState;
      },
    },
  ),
);
