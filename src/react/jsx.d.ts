/* eslint-disable @typescript-eslint/no-unused-vars */
import "react";

/**
 * Declarative Chrome WebMCP `<form>` attributes supported by React JSX.
 */
export interface WebMcpFormAttributes {
  toolname?: string;
  tooldescription?: string;
  toolautosubmit?: boolean | "" | "true" | "false";
}

/**
 * Declarative Chrome WebMCP form-control parameter attributes supported by React JSX.
 */
export interface WebMcpFieldAttributes {
  toolparamdescription?: string;
  toolparamtitle?: string;
}

declare module "react" {
  interface FormHTMLAttributes<T> {
    toolname?: string;
    tooldescription?: string;
    toolautosubmit?: boolean | "" | "true" | "false";
  }

  interface InputHTMLAttributes<T> {
    toolparamdescription?: string;
    toolparamtitle?: string;
  }

  interface SelectHTMLAttributes<T> {
    toolparamdescription?: string;
    toolparamtitle?: string;
  }

  interface TextareaHTMLAttributes<T> {
    toolparamdescription?: string;
    toolparamtitle?: string;
  }
}
