// How much a model picker says about each row. This is PRESENTATION, not the
// Studio Cloud gate — that is `useStudioCloudOpen`, asked of the server, and
// nothing here decides whether a row can be picked. Staff keep the full
// technical rows (modes, reference and LoRA counts, the rows the studio has
// no key for) because they debug renders with them; members get the clean
// gallery view: an icon, the name, a few plain chips.
import { useIsAdmin } from "../lib/auth";

export type PickerDetail = "full" | "simple";

export function usePickerDetail(): PickerDetail {
  return useIsAdmin() ? "full" : "simple";
}
