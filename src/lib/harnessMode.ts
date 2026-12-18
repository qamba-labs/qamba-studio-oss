// The shell harness (`/ui/shell`): the real routes over the seeded LOCAL
// fixture project, with no session. DEV-only and only with the mocked desktop
// bridge — the same two conditions RedesignHarness's `assertSafe` refuses
// without, and main.tsx installs that guard before anything renders, so nothing
// opened this way can write to the cloud. The production build drops it.
export const isShellHarness: boolean = import.meta.env.DEV
  && typeof window !== "undefined"
  && new URLSearchParams(window.location.search).has("harness")
  && new URLSearchParams(window.location.search).has("desktop");
