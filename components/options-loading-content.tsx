import type { ReactNode } from "react";

export function OptionsLoadingContent({
  as: Tag = "span", className, loading, placeholder, children,
}: {
  as?: "span" | "div";
  className: string;
  loading: boolean;
  placeholder?: ReactNode;
  children: ReactNode;
}) {
  return <Tag className={`options-loading-content ${className}`} data-loading={loading} aria-busy={loading || undefined}>
    <Tag className="options-loading-placeholder" aria-hidden="true">
      {placeholder ?? <span className="trade-skeleton options-value-skeleton" />}
    </Tag>
    <Tag className="options-loading-result" inert={loading}>{children}</Tag>
  </Tag>;
}
