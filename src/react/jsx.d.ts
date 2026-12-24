import "react";

/**
 * Declarative Chrome WebMCP `<form>` attributes supported by React JSX.
 */
export interface WebMcpFormAttributes {
  toolname?: string;
  tooldescription?: string;
  /** React drops boolean values of unknown attributes, so pass a string. */
  toolautosubmit?: "" | "true" | "false";
}

/**
 * Declarative Chrome WebMCP form-control parameter attributes supported by React JSX.
 */
export interface WebMcpFieldAttributes {
  toolparamdescription?: string;
  /**
   * Legacy: removed from Chrome in 148. `scanDeclarativeTools` still copies it into the
   * field's schema `title`; prefer `toolparamdescription`.
   */
  toolparamtitle?: string;
}

declare module "react" {
  interface FormHTMLAttributes<T> {
    toolname?: string;
    tooldescription?: string;
    /** React drops boolean values of unknown attributes, so pass a string. */
    toolautosubmit?: "" | "true" | "false";
  }

  interface InputHTMLAttributes<T> {
    toolparamdescription?: string;
    /** Legacy (removed from Chrome in 148); see `WebMcpFieldAttributes.toolparamtitle`. */
    toolparamtitle?: string;
  }

  interface SelectHTMLAttributes<T> {
    toolparamdescription?: string;
    /** Legacy (removed from Chrome in 148); see `WebMcpFieldAttributes.toolparamtitle`. */
    toolparamtitle?: string;
  }

  interface TextareaHTMLAttributes<T> {
    toolparamdescription?: string;
    /** Legacy (removed from Chrome in 148); see `WebMcpFieldAttributes.toolparamtitle`. */
    toolparamtitle?: string;
  }
}
