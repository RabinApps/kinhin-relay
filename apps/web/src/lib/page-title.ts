import { PRODUCT_NAME } from "@kinhin-relay/brand";
import { useEffect } from "react";

/** Names the browser tab after the page, such as "Runners · Kinhin Pro". */
export function usePageTitle(title: string | null | undefined) {
  useEffect(() => {
    document.title = title ? `${title} · ${PRODUCT_NAME}` : PRODUCT_NAME;

    return () => {
      document.title = PRODUCT_NAME;
    };
  }, [title]);
}
