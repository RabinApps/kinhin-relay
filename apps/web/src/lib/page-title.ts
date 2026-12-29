import { useEffect } from "react";
import { PRODUCT_NAME } from "@kinhin-relay/brand";

/** Names the browser tab after the page, such as "Runners · Kinhin Relay". */
export function usePageTitle(title: string | null | undefined) {
  useEffect(() => {
    document.title = title ? `${title} · ${PRODUCT_NAME}` : PRODUCT_NAME;

    return () => {
      document.title = PRODUCT_NAME;
    };
  }, [title]);
}
