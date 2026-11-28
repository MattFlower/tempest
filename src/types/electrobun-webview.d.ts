// JSX typing for Electrobun's <electrobun-webview> custom element.
import type { DetailedHTMLProps, HTMLAttributes } from "react";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "electrobun-webview": DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
        src?: string;
        html?: string;
        preload?: string;
        partition?: string;
        renderer?: "native" | "cef";
        /** Comma-separated CSS selectors that punch holes in the native layer. */
        masks?: string;
        "navigation-rules"?: string;
        "data-browser-tab-id"?: string;
      };
    }
  }
}
