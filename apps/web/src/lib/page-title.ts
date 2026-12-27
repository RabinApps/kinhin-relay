import { useEffect } from "react";
import { PRODUCT_NAME } from "@kinhin-relay/brand";

const APP = PRODUCT_NAME;

/** Names the browser tab after the page, such as "Runners · Kinhin Relay". */
export function usePageTitle(title: string | null | undefined) {
  useEffect(() => {
    document.title = title ? `${title} · ${APP}` : APP;

    return () => {
      document.title = APP;
    };
  }, [title]);
}
