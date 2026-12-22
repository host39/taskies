import { useMedia } from "@web/components/Shell/useMedia";

/** True below the `md` breakpoint, the phone layout. Renders on a server as wide. */
export function usePhone(): boolean {
  return useMedia("(max-width: 767px)");
}
